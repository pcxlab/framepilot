import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const projectRoot = path.dirname(fileURLToPath(import.meta.url));
const workspaceDir = path.resolve(projectRoot, 'workspace').replace(/\\/g, '/');
const escapedWorkspaceDir = workspaceDir.replace(/[()[\]{}*?!+@]/g, '\\$&');

export default defineConfig({
  plugins: [react()],
  server: {
    watch: {
      ignored: [escapedWorkspaceDir, `${escapedWorkspaceDir}/**`]
    },
    proxy: {
      '/api': {
        target: process.env.VITE_API_TARGET || 'http://127.0.0.1:4317',
        // Disable proxy timeouts so 10 GB+ streaming uploads and FFprobe inspection never abort mid-flight.
        timeout: 0,
        proxyTimeout: 0
      }
    }
  }
});
