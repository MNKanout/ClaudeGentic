import { defineConfig } from 'vite';

// https://vitejs.dev/config
export default defineConfig({
  build: {
    rollupOptions: {
      // Load these from node_modules at runtime instead of bundling them: the
      // SDK is ESM-only and finds its Claude Code binary relative to its own
      // files, and the MCP library is the one the SDK itself uses.
      external: [
        '@anthropic-ai/claude-agent-sdk',
        'zod',
        /^@modelcontextprotocol\/sdk(\/|$)/,
      ],
    },
  },
});
