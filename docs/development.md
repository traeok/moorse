# Development

moorse is a single [Bun](https://bun.sh) process serving a
[Hono](https://hono.dev) API, Server-Sent Events (SSE) stream, and WebSocket
terminal bridge alongside a React + Tailwind CSS frontend (with
[visx](https://airbnb.io/visx) charts, [CodeMirror](https://codemirror.net)
Compose editor, and [xterm.js](https://xtermjs.org) container shell).

## Getting started

```bash
bun install
bun run dev        # API on :7070, UI with hot reload on :5173
bun run dev:demo   # same, using made-up demo data
```

## Testing and checks

```bash
bun test           # run unit and component tests
bun run typecheck  # TypeScript check (tsc --noEmit)
bun run lint       # Biome lint and format check
bun run format     # auto-format with Biome
```

## Building

```bash
bun run build      # production client bundle + dist/server.js
bun run build:mac  # standalone single-file macOS binary (dist/moorse)
```

Start a production build with:

```bash
bun run start      # or bun run start:demo
```

## Platform notes

- **GPU metrics:** AMD (`/sys`), NVIDIA (`nvidia-smi` via the NVIDIA Container
  Toolkit), and Apple Silicon (`macmon`).
- **Container engines:** Docker Engine (`unix://`, `tcp://`, `http://`) and
  Podman's Docker-compatible socket via `DOCKER_HOST`.
