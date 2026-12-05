#!/bin/sh
# Create the GPU sandbox. The Daytona CLI has no GPU create verb yet (2.8.0), so this mints a
# 2-hour project key with the CLI and posts to /sandboxes/gpu. The key never touches disk or stdout.
# 1 GPU (platform default type), 4 cores, 32 GiB RAM, 150 GiB disk; deletes after 45 idle min or 4 h.
set -eu
KEY=$(daytona key mint --name bellbot-gpu-create --permission write:sandboxes,read:sandboxes --expires 2h -o json \
      | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["token"])')
curl -sS -X POST https://api.daytona.com/sandboxes/gpu \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"name":"bellbot-speech-gpu","image":"bellbot-gpu-torch","gpu":1,"cpu":4,"cores_max":4,
       "memory_mib":32768,"disk_mib":153600,"disk_max_mib":153600,"labels":{"app":"bellbot-speech-gpu"},
       "lifecycle_policy":{"idle_expiry_seconds":2700,"on_idle_timeout":"delete","timeout_seconds":14400,"on_timeout":"delete"},
       "wait_seconds":60}' \
  | python3 -c 'import json,sys; d=json.load(sys.stdin); print(json.dumps({k:d.get(k) for k in ("id","status","gpu_count","gpu_type","region_id","error")} if "id" in d else d, indent=1))'
