JEEKO AGRITECH LLP — Jeeko Nexus WhatsApp QR Bridge
====================================================

1) LOCAL PC (Permanent Session on Hard Drive):
   Double-click START-WHATSAPP-BRIDGE.bat
   Open Jeeko Nexus -> Settings -> WhatsApp QR & Cloud -> Scan QR once.

2) RENDER.COM FREE PLAN — PERMANENT WHATSAPP SESSION (No Re-Scan on Restart):
   Option A — Upstash Redis (Free Forever, Recommended):
     1. Create a free Redis database at https://upstash.com
     2. Copy UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN
     3. In Render Dashboard -> Your Service -> Environment -> Add both keys -> Save Changes.
     4. Scan QR once. Your session now auto-restores after every Render sleep or redeploy!

   Option B — JSONBin.io (Free Forever):
     Add JSONBIN_BIN_ID and JSONBIN_API_KEY in Render Environment variables.

   Verify status anytime at: https://your-render-url.onrender.com/api/health
