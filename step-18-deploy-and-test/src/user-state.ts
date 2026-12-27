import { DurableObject } from "cloudflare:workers";
import {
  DRAFT_TTL_MS,
  isValidLine,
  MAX_DRAFT_LINES,
  MAX_LINE_QUANTITY,
  type AddToDraftInput,
  type AddToDraftResult,
  type Draft,
  type DraftSnapshot,
  type SubmissionRecord,
} from "./draft-state";
import type { CreatedOrder } from "./order-commands";
import { tenantObjectName, type TenantContext } from "./tenant";
import {
  WRITE_LIMIT_PER_MINUTE,
  WRITE_LIMIT_WINDOW_MS,
  TOOL_CALL_LIMIT_PER_MINUTE,
  type WriteLimitResult,
} from "./write-limit";

/**
 * One signed-in user's exact little store: the draft order they are building
 * and how many tool calls and write calls they have made this minute.
 *
 * The MCP handler stays stateless, as Cloudflare's handler docs recommend. Each
 * user gets one object named by the tenant helper (`org:<orgId>:user:<userId>`),
 * and every request for that name reaches the same instance, so two parallel
 * calls cannot both read a stale count. The name is built by the server from the
 * verified token, never from tool input.
 */

const DRAFT_KEY = "draft";
const RATE_KEY = "writeLimit";
const TOOL_RATE_KEY = "toolCallLimit";
const SUBMISSION_KEY = "lastSubmission";

type RateWindow = { windowStart: number; count: number };

/**
 * The Durable Object class.
 *
 * Methods are called over RPC by the tools. Storage holds everything that must
 * survive a restart: class fields would be lost when the object is evicted.
 */
export class UserState extends DurableObject<Env> {
  /**
   * Count one write call and say whether it may proceed.
   *
   * The read and write happen in one storage transaction, so two simultaneous
   * calls are serialized: the second sees the first one's count. A refused call
   * does not increment the counter, so the user can retry after the window.
   */
  async checkWrite(): Promise<WriteLimitResult> {
    const now = Date.now();
    const windowStart = Math.floor(now / WRITE_LIMIT_WINDOW_MS);
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil(((windowStart + 1) * WRITE_LIMIT_WINDOW_MS - now) / 1000),
    );

    return this.ctx.storage.transaction(async (transaction) => {
      const stored = await transaction.get<RateWindow>(RATE_KEY);
      const window =
        stored && stored.windowStart === windowStart
          ? stored
          : { windowStart, count: 0 };

      if (window.count >= WRITE_LIMIT_PER_MINUTE) {
        return { allowed: false, remaining: 0, retryAfterSeconds };
      }

      window.count += 1;
      await transaction.put(RATE_KEY, window);
      return {
        allowed: true,
        remaining: WRITE_LIMIT_PER_MINUTE - window.count,
        retryAfterSeconds: 0,
      };
    });
  }

  /** Count every tool call, including read-only searches, for this user. */
  async checkToolCall(): Promise<WriteLimitResult> {
    const now = Date.now();
    const windowStart = Math.floor(now / WRITE_LIMIT_WINDOW_MS);
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil(((windowStart + 1) * WRITE_LIMIT_WINDOW_MS - now) / 1000),
    );
    return this.ctx.storage.transaction(async (transaction) => {
      const stored = await transaction.get<RateWindow>(TOOL_RATE_KEY);
      const window = stored?.windowStart === windowStart
        ? stored
        : { windowStart, count: 0 };
      if (window.count >= TOOL_CALL_LIMIT_PER_MINUTE) {
        return { allowed: false, remaining: 0, retryAfterSeconds };
      }
      window.count += 1;
      await transaction.put(TOOL_RATE_KEY, window);
      return {
        allowed: true,
        remaining: TOOL_CALL_LIMIT_PER_MINUTE - window.count,
        retryAfterSeconds: 0,
      };
    });
  }

  /** Read the user's draft and the last order it was submitted as, if any. */
  async readDraft(): Promise<DraftSnapshot> {
    const [draft, lastSubmission] = await Promise.all([
      this.ctx.storage.get<Draft>(DRAFT_KEY),
      this.ctx.storage.get<SubmissionRecord>(SUBMISSION_KEY),
    ]);
    return { draft: draft ?? null, lastSubmission: lastSubmission ?? null };
  }

  /**
   * Merge one tool call into the draft: set the customer, date or status when
   * given, and append lines. A repeated product name adds to that line's
   * quantity, so "add two more" does not leave two lines for one product.
   */
  async addToDraft(input: AddToDraftInput): Promise<AddToDraftResult> {
    const now = Date.now();
    const existing = await this.ctx.storage.get<Draft>(DRAFT_KEY);
    // Millisecond timestamps can be equal for two quick edits. The submit
    // path uses this value as a version check, so every accepted edit must move
    // it forward even when the clock has not ticked yet.
    const updatedAt = Math.max(now, (existing?.updatedAt ?? now - 1) + 1);
    const draft: Draft = existing ?? {
      draftId: crypto.randomUUID(),
      customerEmail: null,
      orderedAt: null,
      status: "pending",
      lines: [],
      updatedAt,
    };

    if (input.lines) {
      for (const addition of input.lines) {
        if (!isValidLine(addition)) {
          return {
            ok: false,
            message: `Each line needs a product name and a whole quantity between 1 and ${MAX_LINE_QUANTITY}.`,
          };
        }
        const productName = addition.productName.trim();
        const index = draft.lines.findIndex(
          (line) => line.productName.toLowerCase() === productName.toLowerCase(),
        );
        if (index >= 0) {
          const merged = draft.lines[index]!.quantity + addition.quantity;
          if (merged > MAX_LINE_QUANTITY) {
            return {
              ok: false,
              message: `That would make more than ${MAX_LINE_QUANTITY} units of ${draft.lines[index]!.productName}. Lower the quantity and retry.`,
            };
          }
          draft.lines[index] = { productName: draft.lines[index]!.productName, quantity: merged };
        } else {
          if (draft.lines.length >= MAX_DRAFT_LINES) {
            return {
              ok: false,
              message: `The draft already has ${MAX_DRAFT_LINES} lines, the most one order can hold. Submit it or clear it before adding more products.`,
            };
          }
          draft.lines.push({ productName, quantity: addition.quantity });
        }
      }
    }

    if (input.customerEmail !== undefined) {
      draft.customerEmail = input.customerEmail.trim().toLowerCase();
    }
    if (input.orderedAt !== undefined) draft.orderedAt = input.orderedAt;
    if (input.status !== undefined) draft.status = input.status;
    draft.updatedAt = updatedAt;

    await this.ctx.storage.put(DRAFT_KEY, draft);
    // The alarm is this object's own timer; nothing polls the namespace. Each
    // change moves it, so only a draft idle for a full day is cleared.
    await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);
    return { ok: true, draft };
  }

  /** Remove the draft. The last submission is kept so a retry can still see it. */
  async clearDraft(): Promise<{ cleared: boolean }> {
    const cleared = await this.ctx.storage.delete(DRAFT_KEY);
    await this.ctx.storage.deleteAlarm();
    return { cleared };
  }

  /**
   * Record the order the draft became, then clear the draft. The order is
   * already committed in Neon when this runs, so a storage failure leaves the
   * draft in place and the retry finds the existing order by its draft id.
   *
   * `submittedUpdatedAt` is the draft's version when the order was read. If the
   * draft changed while the order was being saved, the order holds the older
   * version, so the newer lines are kept under a fresh draft id. That way a
   * later submit creates their own order instead of colliding with this one.
   */
  async completeSubmit(submission: {
    draftId: string;
    order: Omit<CreatedOrder, "outboxEventIds">;
    submittedUpdatedAt: number;
  }): Promise<{ cleared: boolean; draftChanged: boolean }> {
    const draft = await this.ctx.storage.get<Draft>(DRAFT_KEY);
    await this.ctx.storage.put<SubmissionRecord>(SUBMISSION_KEY, {
      draftId: submission.draftId,
      order: submission.order,
      submittedAt: Date.now(),
    });

    if (!draft || draft.draftId !== submission.draftId) {
      return { cleared: false, draftChanged: false };
    }

    if (draft.updatedAt !== submission.submittedUpdatedAt) {
      // A line arrived while the order was saving. Keep it, and give the draft
      // a new id so submitting it does not find this order by draft id.
      await this.ctx.storage.put(DRAFT_KEY, { ...draft, draftId: crypto.randomUUID() });
      return { cleared: false, draftChanged: true };
    }

    await this.ctx.storage.delete(DRAFT_KEY);
    await this.ctx.storage.deleteAlarm();
    return { cleared: true, draftChanged: false };
  }

  /**
   * The object's own timer. It runs even when no request arrives, and only
   * after a draft has had no change for a day. A draft touched in the meantime
   * just moves its alarm later.
   */
  async alarm(): Promise<void> {
    const draft = await this.ctx.storage.get<Draft>(DRAFT_KEY);
    if (!draft) {
      await this.ctx.storage.deleteAlarm();
      return;
    }

    const remaining = draft.updatedAt + DRAFT_TTL_MS - Date.now();
    if (remaining > 0) {
      // The draft changed since the alarm was set; wait for the real expiry.
      await this.ctx.storage.setAlarm(Date.now() + remaining);
      return;
    }

    await this.ctx.storage.delete(DRAFT_KEY);
    console.log("user-state.draft-expired", {
      event: "user-state.draft-expired",
      draftId: draft.draftId,
    });
  }
}

/**
 * The loopback namespaces this Worker exports. The config names its entrypoint
 * by path, so `cf workers types` cannot infer the named exports; declaring the
 * shape here once keeps that limitation in one place, and the cast at the call
 * site is checked against this type.
 */
export type WorkerExports = {
  UserState: DurableObjectNamespace<UserState>;
};

/**
 * Reach the signed-in user's object. The name comes from the tenant helper and
 * the verified context, so a model can neither pick nor guess another user's
 * object, and the same person always lands on the same instance.
 */
export function userStateFor(
  exports: WorkerExports,
  ctx: Pick<TenantContext, "orgId" | "userId">,
): DurableObjectStub<UserState> {
  return exports.UserState.getByName(tenantObjectName(ctx));
}
