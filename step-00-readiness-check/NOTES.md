# Step 00 Readiness Notes

These results are based on my checks and the information I reported. The `Passed?` column records my self-assessment.

## Environment versions

| Tool | Version |
| --- | --- |
| Git | `git version 2.44.0.windows.1` |
| Node.js | `v26.13.1` |
| npm | `10.9.0` |
| Python | `3.13.2` |
| Wrangler | `4.169.1` |

## Seven readiness checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Yes (reported) | I forked and cloned the repository and configured my Git remotes. |
| 2. The terminal | Yes (reported) | I completed the terminal environment checks and learned how temporary environment variables work in Windows. |
| 3. Reading TypeScript | Yes (reported) | I examined the `checkStock` function and understood its input validation, `await fetch`, and HTTP error handling. |
| 4. HTTP, JSON and APIs | Yes (reported) | I used `curl.exe` to inspect the Panaversity GitHub API and received HTTP 200. I learned about HTTP methods, URLs, headers, status codes, response bodies, JSON, and authorization. |
| 5. SQL basics | Yes (reported) | I worked through a query using `SELECT`, `JOIN`, `WHERE`, `GROUP BY`, and `SUM`. I also learned about primary and foreign keys. |
| 6. Keeping secrets safe | Yes (reported) | I learned about `.gitignore`, `.dev.vars`, `.dev.vars.example`, environment variables, and setting production secrets with `wrangler secret put`. |
| 7. Working with an AI coding assistant | Yes (adapted for Codex; reported) | With Sir Zia's approval, I used OpenAI Codex instead of Claude Code. I reviewed the official Step 00 readiness instructions, verified that the migrated `build-mcp-server` Codex skill is available, and reviewed its supporting references. I found that some migrated guidance still points to Claude-specific documentation, and the Cloudflare reference includes deprecated `McpAgent` guidance while the bootcamp's root instructions specify `createMcpHandler`. These are verification findings; I did not change the original bootcamp files. |

