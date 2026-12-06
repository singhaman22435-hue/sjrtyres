import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  
  build: {
    // Target modern browsers for smaller output
    target: 'es2020',
    
    // Inline small assets as base64 (saves HTTP requests)
    assetsInlineLimit: 4096,
    
    // Enable source maps only in dev
    sourcemap: false,
    
    // CSS code splitting for faster initial load
    cssCodeSplit: true,
    
    rollupOptions: {
      output: {
        // Consistent file naming for better CDN caching
        chunkFileNames: 'assets/[name]-[hash].js',
        entryFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash].[ext]',
      }
    },
  },
  
  server: {
    hmr: { overlay: false },    // Disable error overlay (less visual noise)
  }
})
