#!/bin/bash
# Kill any process on port 3000
fuser -k 3000/tcp 2>/dev/null
sleep 1
# Start server in background
npx ts-node src/index.ts &
sleep 3
curl -s http://localhost:3000/api/health 2>/dev/null && echo "Server ready" || echo "Server not ready"