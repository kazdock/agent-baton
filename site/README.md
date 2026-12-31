# Agent Baton website

Run `make preview-site` from the repository root, then open http://127.0.0.1:8787/ or http://127.0.0.1:8787/ja/. Only Python 3 is required. Restart the preview after editing.

- Edit the shared HTML in `template.html` and both dictionaries in `content/`. The build escapes text values.
- `make build-site` replaces the generated `site/public/` directory. Only that directory is deployed. The app icon and demo GIF come from the existing repository assets.
- Use `/?lang=en` for an explicit English link. A first visit to the bare root with a Japanese browser opens the Japanese page. The switcher remembers the chosen language in local storage. The Japanese URL always opens directly.
- The board still and both 1200 × 630 social images are static previews in `assets/`. Review them when the UI or headline changes.

For the maintainer, `make deploy-site` uses an authenticated Wrangler CLI to deploy Cloudflare Workers Static Assets at https://agent-baton.kazdock.com. Check both languages, the demo controls and the latest release link after deployment. App releases do not require a site deployment.
