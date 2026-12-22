# PDFMaster deployment

PDFMaster has a React/Vite frontend, an Express API, and a Python/PyMuPDF processing service. The current application keeps the existing 33 tool IDs and routes. Tools implemented in `src/process.js` continue to process in the user's browser; the existing server-supported tools use the Node API and Python service. GitHub Pages serves static files only and cannot receive server-side uploads. Do not describe browser-side operations as backend processed.

## GitHub Pages frontend

1. Push this repository to GitHub and use the `main` branch, or change `.github/workflows/pages.yml` to match your deployment branch.
2. In **Settings > Pages > Build and deployment**, select **GitHub Actions**.
3. In **Settings > Secrets and variables > Actions > Variables**, add `VITE_API_BASE_URL` with the full public API prefix, for example `https://pdfmaster-api.onrender.com/api`. This value is public and must not contain a secret.
4. Push to `main` or run **Deploy GitHub Pages** from the Actions tab.

The workflow runs `npm ci` and `npm run build`, then deploys `dist`. Vite derives the project path (`/<repository>/`) from `GITHUB_REPOSITORY`; React Router uses that base and `dist/404.html` provides the GitHub Pages fallback for direct route refreshes.

Local build commands:

```sh
npm ci
npm run build
```

For a local build that mimics a GitHub project page:

```sh
# PowerShell
$env:GITHUB_ACTIONS = 'true'
$env:GITHUB_REPOSITORY = 'OWNER/REPOSITORY'
$env:VITE_API_BASE_URL = 'https://pdfmaster-api.onrender.com/api'
npm run build
```

For a local development server, leave `VITE_API_BASE_URL` unset to use `/api`; Vite proxies that path to `http://localhost:5000`. Install the Python dependencies with `python -m pip install -r requirements.txt`, then run `npm run dev` after installing Node and Python.

## Render services

The included `render.yaml` defines two web services. Create them with **New > Blueprint** from this repository, or create each service manually using the settings below. Both services need public HTTPS URLs. The Blueprint selects Render Starter instances for both services; review the current service cost in Render before applying it. If you choose an instance that sleeps while idle, cold starts can take longer than normal requests.

### Python processing service

- Root directory: repository root
- Runtime: Python
- Build command: `pip install -r requirements.txt`
- Start command: `gunicorn --bind 0.0.0.0:$PORT --workers 1 --threads 4 --timeout 135 server.python_service:app`
- Health check path: `/healthz`
- Environment variables:
  - `PYTHON_VERSION=3.11.9`
  - `MAX_FILE_SIZE=52428800` (50 MiB per file)
  - `MAX_TOTAL_UPLOAD_SIZE=104857600` (100 MiB per request)
  - `PROCESSING_TIMEOUT_SECONDS=120`

This service uses its OS temporary directory and removes per-request files after responding. It requires writable temporary storage; it does not need a persistent disk.

### Node API service

- Root directory: repository root
- Runtime: Node
- Build command: `npm ci`
- Start command: `npm start`
- Health check path: `/healthz`
- Environment variables:
  - `NODE_VERSION=24.24.0` (Node 24)
  - `CLIENT_ORIGIN=https://OWNER.github.io` (exact origin, no trailing slash; project pages use the same origin)
  - `PYTHON_SERVICE_URL=https://YOUR-PYTHON-SERVICE.onrender.com` (origin only, no `/process` suffix)
  - `MAX_FILE_SIZE=52428800`
  - `MAX_TOTAL_UPLOAD_SIZE=104857600`
  - `PROCESSING_TIMEOUT_MS=120000`
  - `PORT` is supplied by Render; do not set it manually

After both services deploy, set the GitHub Actions variable `VITE_API_BASE_URL` to `https://YOUR-NODE-SERVICE.onrender.com/api` and redeploy Pages. Check `https://YOUR-NODE-SERVICE.onrender.com/healthz` and `/api/health`; `/api/health` reports 503 when Python is unavailable.

No secrets are required by this configuration. Keep any future private credentials exclusively in Render environment variables and never prefix them with `VITE_`.

## Uploads, timeouts, and service scope

The API accepts up to 10 files, up to 50 MiB each, with a 100 MiB combined request cap. Multer writes to the OS temporary directory (or `UPLOAD_DIR` if set); Node removes uploaded temp files on success and error. Python also uses request-scoped temporary directories. Processing has a 120 second default timeout in both services. Large PDFs remain subject to the memory and runtime limits of the selected Render instance. Increase limits only after checking the plan's memory and request constraints.

The Node API currently forwards `protect`, `unlock`, `redact`, `sign`, `forms`, `compress`, and `repair` jobs to Python. Office/HTML conversions use LibreOffice in the Node service and will return a clear unavailable error unless LibreOffice is installed; Render's default Node runtime does not include it. Other existing tool IDs retain their browser implementations. This deployment does not move every browser operation to Python, and the frontend necessarily holds selected files in browser memory for those operations.

The browser uses `VITE_API_BASE_URL` only for server-backed jobs. The public URL is not a credential. CORS allows only the exact `CLIENT_ORIGIN`, while requests with no `Origin` are accepted for health checks and service-to-service calls.

## Verification commands

```sh
npm run build
npm test
npm run test:python
```

To verify the production base and API URL on PowerShell:

```powershell
$env:GITHUB_ACTIONS = 'true'
$env:GITHUB_REPOSITORY = 'OWNER/REPOSITORY'
$env:VITE_API_BASE_URL = 'https://pdfmaster-api.onrender.com/api'
npm run build
Get-Content dist\index.html
Get-ChildItem dist\assets -File | Select-String 'https://pdfmaster-api.onrender.com/api'
Test-Path dist\404.html
```

The API URL is embedded into the public JavaScript bundle at build time. Do not put private values in it. A successful static build does not verify Render availability; verify both health URLs after deployment. No production service has been deployed from this repository.
