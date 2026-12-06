const rawBase = import.meta.env.VITE_API_BASE_URL || '';

/**
 * Base origin URL for backend API requests (without trailing `/api`).
 * In production on Cloudflare Pages, set `VITE_API_BASE_URL` to your Cloudflare Worker URL
 * (e.g., https://sjr-tyres-api.<subdomain>.workers.dev).
 */
export const API_URL = rawBase
  ? rawBase.replace(/\/+$/, '')
  : (import.meta.env.PROD ? '' : 'http://localhost:5005');
