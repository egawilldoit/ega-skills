---
name: t3-connect-environment-audit
description: Use when T3 Connect shows duplicate or offline environments, or when you need an environment ID and linked date before removal.
---

# T3 Connect environment audit

Identify the exact registration before proposing a cleanup. This skill is read-only.

1. On the machine to keep, run `t3 connect status`. Record whether it is connected. This checks the host; it does not establish the account's registration date.
2. In the signed-in T3 Connect account, open its Environments list. If the UI does not show IDs or dates, open browser DevTools → Network, refresh the list, and inspect the **Response** of its successful environment-list request. Do not use failed connection responses, copy headers or cookies, read local credentials, or replay private endpoints.
3. Compare each candidate's label, full `environmentId`, `linkedAt` (UTC, or unknown), and connection state when shown. If the active host's identity is uncertain, use a trusted host-to-ID mapping or ask the owner to confirm the exact IDs. A duplicate name, an older date, or an offline state alone never proves a registration is stale.
4. Report `Keep / Candidate / Unknown`, with one reason per row and the proposed scope. Client-side removal hides a machine on that client; account-level removal can affect other devices. Stop before either kind of removal. Any unlink needs separate approval for the exact ID and scope.

Optional terminal view: if the authorized operator has saved the successful **response body only** locally as `environments.json`, run this in the same directory. Do not upload the full payload or save it in a repo.

```bash
python3 -c 'import json, sys
try:
    data = json.load(sys.stdin)
except ValueError:
    sys.exit("Invalid JSON; save the successful environment-list response body.")
rows = data.get("environments") if isinstance(data, dict) else None
if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
    sys.exit("Expected an environments list; inspect the successful account response.")
if not rows:
    print("No environments in this response.")
for row in rows:
    print(json.dumps({key: row.get(key) for key in ("label", "environmentId", "linkedAt")}))
' < environments.json
```

[T3 CLI](https://t3.codes/docs/cli) · [T3 remote access](https://t3.codes/docs/remote-access)
