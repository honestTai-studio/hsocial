# hsocial Official Website (`website/`)

Zero-dependency static website built for `https://hsocial.app` (Cloudflare Workers + R2 `STATIC_BUCKET` in `hsocial-portal`).

## Build

```bash
node website/build.mjs          # Build website/dist/
node website/build.mjs --sync   # Refresh 14-day GitHub commit sparkline from local git history before building
```

## Live Official Portal APIs

When deployed behind `hsocial-portal` (`https://hsocial.app`), the site automatically hydrates from:

- `GET /api/public/bootstrap` — Live site metadata, GitHub stats, signed releases, and active sponsors (with **HRouter** as #1 Premier Sponsor)
- `GET /api/marketplace/catalog` — Official MCP servers & hot-loadable platform plugins
- `POST /api/public/sponsors/apply` — Self-service sponsorship application form with Resend notifications and Admin 1-click approval (fallback email: `sponsor@hsocial.app`)
