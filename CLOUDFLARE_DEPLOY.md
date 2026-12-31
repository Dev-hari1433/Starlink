# Deploy the landing page on Cloudflare

```bash
npm install
npm run build
cd cloudflare
npm install
npx wrangler login
npx wrangler deploy
```

The first deploy after the web sharing app was removed also deletes its `SignalHub` Durable
Object and the temporary room data in it. Cloudflare cannot roll the Worker back past that deploy.
