import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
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
