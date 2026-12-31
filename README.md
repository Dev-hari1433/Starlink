# Starlink

The landing page for Starlink, a private file transfer app. Live at
[starlink.tonystark1.workers.dev](https://starlink.tonystark1.workers.dev).

The in-browser sharing app that used to be here has been removed. It is still in the Git history.

## Run it

Needs Node.js 20 or newer.

```bash
npm install
npm run dev      # http://localhost:5173
npm run build    # output in client/dist
npm start        # serves the build on http://localhost:4173, or on PORT
```

## Where things are

- `client/src/components/landing/`: the page sections and their styles
- `client/src/components/landing/app-target.ts`: where the Send and Receive buttons go
- `cloudflare/`: the Worker that hosts the page ([how to deploy](CLOUDFLARE_DEPLOY.md))
