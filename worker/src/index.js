import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { neon } from '@neondatabase/serverless';
import { SignJWT, jwtVerify } from 'jose';
import { unzipSync, strFromU8 } from 'fflate';

const app = new Hono();

app.use('*', cors({
  origin: '*',
  allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization'],
}));

let schemaReady = false;

function getSql(env) {
  if (!env.DATABASE_URL) {
    throw new Error('DATABASE_URL secret is not configured');
  }
  return neon(env.DATABASE_URL);
}

function getSecretKey(env) {
  const secret = env.SECRET_KEY || 'super-secret-sjr-key-2026';
  return new TextEncoder().encode(secret);
}

async function ensureSchema(sql) {
  if (schemaReady) return;
  await sql`
    CREATE TABLE IF NOT EXISTS leads (
      id SERIAL PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      email VARCHAR(255) NOT NULL,
      phone VARCHAR(50),
      inquiry_type VARCHAR(100),
      message TEXT,
      status VARCHAR(50) DEFAULT 'Pending',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS products (
      id SERIAL PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      category VARCHAR(100),
      fitment VARCHAR(100),
      brand VARCHAR(100),
      applications JSONB,
      image TEXT,
      images JSONB,
      description TEXT,
      specs JSONB,
      metrics JSONB,
      is_featured BOOLEAN DEFAULT FALSE,
      stock_count INTEGER DEFAULT 0,
      low_stock_threshold INTEGER DEFAULT 10,
      meta_title VARCHAR(255),
      meta_description TEXT,
      meta_keywords TEXT
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS content (
      id SERIAL PRIMARY KEY,
      key VARCHAR(100) UNIQUE NOT NULL,
      value JSONB,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS logs (
      id SERIAL PRIMARY KEY,
      user_id VARCHAR(100),
      action VARCHAR(255),
      details JSONB,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `;
  schemaReady = true;
}

async function logAction(sql, userId, action, details) {
  try {
    await sql`
      INSERT INTO logs (user_id, action, details)
      VALUES (${userId}, ${action}, ${JSON.stringify(details)}::jsonb)
    `;
  } catch (err) {
    console.error('Log error:', err);
  }
}

async function requireAuth(c, next) {
  const authHeader = c.req.header('Authorization') || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
  if (!token) {
    return c.json({ error: 'Token is missing!' }, 401);
  }
  try {
    await jwtVerify(token, getSecretKey(c.env), { algorithms: ['HS256'] });
    return await next();
  } catch (err) {
    return c.json({ error: `Token is invalid or expired! ${err.message}` }, 401);
  }
}

function formatProduct(p) {
  return {
    id: p.id,
    name: p.name,
    category: p.category,
    fitment: p.fitment,
    brand: p.brand,
    applications: p.applications || [],
    image: p.image,
    images: p.images || [],
    description: p.description,
    specs: p.specs || {},
    metrics: p.metrics || {},
    isFeatured: p.is_featured,
    stock_count: p.stock_count ?? 0,
    low_stock_threshold: p.low_stock_threshold ?? 10,
    meta_title: p.meta_title || '',
    meta_description: p.meta_description || '',
    meta_keywords: p.meta_keywords || '',
  };
}

async function sha1Hex(input) {
  const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function uploadToCloudinary(file, env) {
  const cloudinaryUrl = env.CLOUDINARY_URL;
  if (!cloudinaryUrl) {
    throw new Error('CLOUDINARY_URL secret is not configured in Cloudflare Worker.');
  }
  const match = cloudinaryUrl.match(/^cloudinary:\/\/([^:]+):([^@]+)@(.+)$/);
  if (!match) {
    throw new Error('Invalid CLOUDINARY_URL format.');
  }
  const [, apiKey, apiSecret, cloudName] = match;
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const folder = 'sjr_tyres';
  const signature = await sha1Hex(`folder=${folder}&timestamp=${timestamp}${apiSecret}`);

  const form = new FormData();
  form.append('file', file);
  form.append('api_key', apiKey);
  form.append('timestamp', timestamp);
  form.append('folder', folder);
  form.append('signature', signature);

  const res = await fetch(`https://api.cloudinary.com/v1_1/${cloudName}/image/upload`, {
    method: 'POST',
    body: form,
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error?.message || 'Cloudinary upload failed');
  }
  return data.secure_url;
}

async function extractDocText(docFile) {
  if (!docFile || !docFile.name) return '';
  const lower = docFile.name.toLowerCase();
  if (lower.endsWith('.txt')) {
    return await docFile.text();
  }
  if (lower.endsWith('.docx')) {
    try {
      const files = unzipSync(new Uint8Array(await docFile.arrayBuffer()));
      const xmlBytes = files['word/document.xml'];
      if (!xmlBytes) return '';
      const xml = strFromU8(xmlBytes);
      const paragraphs = xml.split(/<\/w:p>/g).map((chunk) => {
        const texts = Array.from(chunk.matchAll(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g)).map((m) => m[1]);
        return texts.join('');
      });
      return paragraphs
        .filter((p) => p.trim().length > 0)
        .join('\n')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'");
    } catch (err) {
      return `Error parsing docx: ${err.message}`;
    }
  }
  return '';
}

// Health check
app.get('/', (c) => c.json({ status: 'ok', service: 'sjr-tyres-api', runtime: 'cloudflare-workers' }));
app.get('/api/health', (c) => c.json({ status: 'ok', runtime: 'cloudflare-workers' }));

// --- Products API ---
app.get('/api/products', async (c) => {
  try {
    const sql = getSql(c.env);
    await ensureSchema(sql);
    const category = c.req.query('category');
    const size = c.req.query('size');
    const limitParam = parseInt(c.req.query('limit') || '0', 10);

    const rows = await sql`SELECT * FROM products ORDER BY id ASC`;
    let products = rows.map(formatProduct);

    if (category || size) {
      products = products.filter(
        (p) => (!category || p.category === category) && (!size || p.size === size)
      );
    }
    if (limitParam > 0) {
      products = products.slice(0, limitParam);
    }
    return c.json(products);
  } catch (err) {
    console.error('GET /api/products error:', err);
    return c.json([]);
  }
});

app.post('/api/products', requireAuth, async (c) => {
  try {
    const data = await c.req.json();
    const sql = getSql(c.env);
    await ensureSchema(sql);
    const rows = await sql`
      INSERT INTO products (name, category, fitment, brand, image, images, description, is_featured, applications)
      VALUES (
        ${data.name},
        ${data.category},
        ${data.fitment},
        ${data.brand},
        ${data.image || '/tyre images/default.webp'},
        ${JSON.stringify(data.images || [])}::jsonb,
        ${data.description || ''},
        ${Boolean(data.isFeatured)},
        ${JSON.stringify(data.applications || [])}::jsonb
      )
      RETURNING id
    `;
    return c.json({ message: 'Product added successfully', id: rows[0].id }, 201);
  } catch (err) {
    return c.json({ error: err.message }, 500);
  }
});

app.put('/api/products/:id', requireAuth, async (c) => {
  try {
    const productId = parseInt(c.req.param('id'), 10);
    const data = await c.req.json();
    const sql = getSql(c.env);
    await ensureSchema(sql);
    await sql`
      UPDATE products SET
        name = ${data.name},
        category = ${data.category},
        fitment = ${data.fitment},
        brand = ${data.brand},
        image = ${data.image},
        images = ${JSON.stringify(data.images || [])}::jsonb,
        description = ${data.description || ''},
        is_featured = ${Boolean(data.isFeatured)},
        applications = ${JSON.stringify(data.applications || [])}::jsonb
      WHERE id = ${productId}
    `;
    return c.json({ message: 'Product updated successfully' }, 200);
  } catch (err) {
    return c.json({ error: err.message }, 500);
  }
});

app.delete('/api/products/:id', requireAuth, async (c) => {
  try {
    const productId = parseInt(c.req.param('id'), 10);
    const sql = getSql(c.env);
    await ensureSchema(sql);
    await sql`DELETE FROM products WHERE id = ${productId}`;
    return c.json({ message: 'Product deleted successfully' }, 200);
  } catch (err) {
    return c.json({ error: err.message }, 500);
  }
});

app.post('/api/upload', requireAuth, async (c) => {
  try {
    const formData = await c.req.formData();
    const files = formData.getAll('images');
    if (!files || files.length === 0) {
      return c.json({ error: 'No images part' }, 400);
    }
    const urls = [];
    for (const file of files) {
      if (typeof file === 'string' || !file.name) continue;
      const url = await uploadToCloudinary(file, c.env);
      urls.push(url);
    }
    return c.json({ urls }, 200);
  } catch (err) {
    return c.json({ error: err.message }, 500);
  }
});

app.post('/api/products/bulk-upload', requireAuth, async (c) => {
  try {
    const formData = await c.req.formData();
    const folderName = formData.get('folder_name') || 'Unknown Product';
    const category = formData.get('category') || 'Two-Wheeler';
    const fitment = formData.get('fitment') || 'Universal';
    const brand = formData.get('brand') || 'SJR Tyres';

    const imageFiles = formData.getAll('images');
    const imageUrls = [];
    for (const file of imageFiles) {
      if (typeof file === 'string' || !file.name) continue;
      const url = await uploadToCloudinary(file, c.env);
      imageUrls.push(url);
    }
    const mainImage = imageUrls[0] || '';
    const docFile = formData.get('doc');
    const description = docFile && typeof docFile !== 'string' ? await extractDocText(docFile) : '';

    const sql = getSql(c.env);
    await ensureSchema(sql);
    const rows = await sql`
      INSERT INTO products (name, category, fitment, brand, image, images, description, is_featured)
      VALUES (
        ${folderName},
        ${category},
        ${fitment},
        ${brand},
        ${mainImage},
        ${JSON.stringify(imageUrls)}::jsonb,
        ${description},
        ${false}
      )
      RETURNING id
    `;
    return c.json({ message: `Product ${folderName} imported successfully`, id: rows[0].id }, 201);
  } catch (err) {
    return c.json({ error: err.message }, 500);
  }
});

// --- Leads API ---
app.post('/api/contact', async (c) => {
  try {
    const data = await c.req.json();
    if (!data || !data.email) {
      return c.json({ error: 'Missing required fields' }, 400);
    }
    const sql = getSql(c.env);
    await ensureSchema(sql);
    const rows = await sql`
      INSERT INTO leads (name, email, phone, inquiry_type, message, status)
      VALUES (
        ${data.name || ''},
        ${data.email || ''},
        ${data.phone || ''},
        ${data.vehicleType || 'General'},
        ${data.message || ''},
        'Pending'
      )
      RETURNING id
    `;
    return c.json({ message: 'Lead saved successfully', id: String(rows[0].id) }, 201);
  } catch (err) {
    return c.json({ error: err.message }, 500);
  }
});

app.get('/api/leads', requireAuth, async (c) => {
  try {
    const sql = getSql(c.env);
    await ensureSchema(sql);
    const leads = await sql`SELECT * FROM leads ORDER BY created_at DESC`;
    if (!leads.length) {
      return c.json([
        {
          _id: 'mock_lead_1',
          name: 'John Doe',
          email: 'john@example.com',
          phone: '555-1234',
          inquiryType: 'Bulk Order',
          message: 'Interested in 50 truck tyres.',
          status: 'Pending',
          createdAt: new Date().toISOString(),
        },
      ]);
    }
    return c.json(
      leads.map((lead) => ({
        _id: String(lead.id),
        name: lead.name,
        email: lead.email,
        phone: lead.phone,
        inquiryType: lead.inquiry_type,
        message: lead.message,
        status: lead.status,
        createdAt: lead.created_at ? new Date(lead.created_at).toISOString() : null,
      }))
    );
  } catch (err) {
    return c.json({ error: err.message }, 500);
  }
});

app.put('/api/leads/:id', requireAuth, async (c) => {
  const leadId = c.req.param('id');
  if (leadId.startsWith('mock_lead')) {
    return c.json({ message: 'Mock lead updated successfully' }, 200);
  }
  try {
    const { status } = await c.req.json();
    if (!status) return c.json({ error: 'Status is required' }, 400);
    const sql = getSql(c.env);
    await ensureSchema(sql);
    await sql`UPDATE leads SET status = ${status} WHERE id = ${parseInt(leadId, 10)}`;
    return c.json({ message: 'Lead updated successfully' }, 200);
  } catch (err) {
    return c.json({ error: err.message }, 500);
  }
});

app.delete('/api/leads/:id', requireAuth, async (c) => {
  const leadId = c.req.param('id');
  if (leadId.startsWith('mock_lead')) {
    return c.json({ message: 'Mock lead deleted successfully' }, 200);
  }
  try {
    const sql = getSql(c.env);
    await ensureSchema(sql);
    await sql`DELETE FROM leads WHERE id = ${parseInt(leadId, 10)}`;
    return c.json({ message: 'Lead deleted successfully' }, 200);
  } catch (err) {
    return c.json({ error: err.message }, 500);
  }
});

async function safeEqual(a, b) {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(String(a))),
    crypto.subtle.digest('SHA-256', enc.encode(String(b))),
  ]);
  const va = new Uint8Array(ha);
  const vb = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < va.length; i++) diff |= va[i] ^ vb[i];
  return diff === 0;
}

// --- Admin API ---
app.post('/api/admin/login', async (c) => {
  try {
    const data = await c.req.json();
    const expectedUser = c.env.ADMIN_USERNAME || 'admin';
    const expectedPass = c.env.ADMIN_PASSWORD;
    if (!expectedPass) {
      return c.json({ error: 'ADMIN_PASSWORD secret is not configured' }, 500);
    }

    const userMatch = typeof data?.username === 'string' && await safeEqual(data.username, expectedUser);
    const passMatch = typeof data?.password === 'string' && await safeEqual(data.password, expectedPass);

    if (userMatch && passMatch) {
      const token = await new SignJWT({ user: expectedUser })
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuedAt()
        .setExpirationTime('24h')
        .sign(getSecretKey(c.env));

      try {
        const sql = getSql(c.env);
        await ensureSchema(sql);
        const ip = c.req.header('CF-Connecting-IP') || 'unknown';
        await logAction(sql, expectedUser, 'Admin Login', { ip });
      } catch (logErr) {
        console.error('Login log skipped:', logErr);
      }

      return c.json({
        token,
        user: { username: expectedUser, role: 'admin' },
      });
    }
    return c.json({ error: 'Invalid credentials' }, 401);
  } catch (err) {
    return c.json({ error: err.message }, 500);
  }
});

app.get('/api/admin/analytics', requireAuth, async (c) => {
  try {
    const sql = getSql(c.env);
    await ensureSchema(sql);
    const [leadCountRow] = await sql`SELECT COUNT(*)::int as count FROM leads`;
    const [prodCountRow] = await sql`SELECT COUNT(*)::int as count FROM products`;
    const [closedRow] = await sql`SELECT COUNT(*)::int as count FROM leads WHERE status IN ('Closed', 'Shipped')`;
    const productPopularity = await sql`SELECT category as name, COUNT(*)::int as value FROM products GROUP BY category`;
    const leadsByStatus = await sql`SELECT status as name, COUNT(*)::int as value FROM leads GROUP BY status`;

    const totalLeads = leadCountRow.count;
    const closedLeads = closedRow.count;
    const rate = totalLeads > 0 ? Math.round((closedLeads / totalLeads) * 1000) / 10 : 0;

    return c.json({
      total_leads: totalLeads,
      active_products: prodCountRow.count,
      conversion_rate: `${rate}%`,
      product_popularity: productPopularity,
      leads_by_status: leadsByStatus,
    });
  } catch (err) {
    return c.json({ error: err.message }, 500);
  }
});

app.put('/api/admin/inventory/:id', requireAuth, async (c) => {
  try {
    const productId = parseInt(c.req.param('id'), 10);
    const data = await c.req.json();
    const stockCount = parseInt(data.stockCount ?? 0, 10);
    const lowStockThreshold = parseInt(data.lowStockThreshold ?? 10, 10);
    const sql = getSql(c.env);
    await ensureSchema(sql);
    await sql`
      UPDATE products
      SET stock_count = ${stockCount}, low_stock_threshold = ${lowStockThreshold}
      WHERE id = ${productId}
    `;
    await logAction(sql, 'admin', 'Updated Inventory', { product_id: productId, stock: stockCount });
    return c.json({ message: 'Inventory updated' });
  } catch (err) {
    return c.json({ error: err.message }, 500);
  }
});

app.put('/api/admin/seo/:id', requireAuth, async (c) => {
  try {
    const productId = parseInt(c.req.param('id'), 10);
    const data = await c.req.json();
    const sql = getSql(c.env);
    await ensureSchema(sql);
    await sql`
      UPDATE products
      SET meta_title = ${data.metaTitle || ''},
          meta_description = ${data.metaDescription || ''},
          meta_keywords = ${data.metaKeywords || ''}
      WHERE id = ${productId}
    `;
    await logAction(sql, 'admin', 'Updated SEO', { product_id: productId });
    return c.json({ message: 'SEO updated' });
  } catch (err) {
    return c.json({ error: err.message }, 500);
  }
});

app.get('/api/admin/cms', requireAuth, async (c) => {
  try {
    const sql = getSql(c.env);
    await ensureSchema(sql);
    const rows = await sql`SELECT key, value FROM content`;
    const result = {};
    for (const item of rows) {
      result[item.key] = item.value;
    }
    return c.json(result);
  } catch (err) {
    return c.json({ error: err.message }, 500);
  }
});

app.post('/api/admin/cms', requireAuth, async (c) => {
  try {
    const data = await c.req.json();
    const sql = getSql(c.env);
    await ensureSchema(sql);
    for (const [key, value] of Object.entries(data)) {
      await sql`
        INSERT INTO content (key, value)
        VALUES (${key}, ${JSON.stringify(value)}::jsonb)
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = CURRENT_TIMESTAMP
      `;
    }
    await logAction(sql, 'admin', 'Updated CMS', { keys: Object.keys(data) });
    return c.json({ message: 'Content saved' }, 200);
  } catch (err) {
    return c.json({ error: err.message }, 500);
  }
});

app.get('/api/admin/logs', requireAuth, async (c) => {
  try {
    const sql = getSql(c.env);
    await ensureSchema(sql);
    const rows = await sql`SELECT * FROM logs ORDER BY created_at DESC LIMIT 100`;
    return c.json(rows);
  } catch (err) {
    return c.json([]);
  }
});

export default app;
