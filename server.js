require('dotenv/config');
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const nodemailer = require('nodemailer');

const app = express();
const PORT = process.env.PORT || 3000;

// Payment provider configuration
const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY;
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');

console.log('DEBUG: STRIPE_SECRET_KEY is:', STRIPE_SECRET_KEY ? 'SET' : 'NOT SET');

// Email configuration
const SMTP_HOST = process.env.SMTP_HOST;
const SMTP_PORT = process.env.SMTP_PORT || 587;
const SMTP_USER = process.env.SMTP_USER;
const SMTP_PASS = process.env.SMTP_PASS;
const EMAIL_FROM = process.env.EMAIL_FROM || 'noreply@risetogetherinitiative.org';
const EMAIL_TO = process.env.EMAIL_TO || 'risetogetherinitiative8@gmail.com';

// Trust reverse proxy (Render, Railway, Cloudflare) for accurate req.ip and HTTPS detection
app.set('trust proxy', 1);
app.disable('x-powered-by');

// Security headers middleware
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; " +
        "script-src 'self' 'unsafe-inline'; " +
        "style-src 'self' 'unsafe-inline' https://unpkg.com https://fonts.googleapis.com; " +
        "font-src 'self' https://unpkg.com https://fonts.gstatic.com data:; " +
        "img-src 'self' data: https:; " +
        "media-src 'self'; " +
        "connect-src 'self' https://api.web3forms.com; " +
        "frame-ancestors 'self';"
    );
    if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
        res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
});

// Restrict CORS to the configured site origin and local dev origins
const allowedOrigins = new Set([
    BASE_URL,
    `http://localhost:${PORT}`,
    `http://127.0.0.1:${PORT}`
]);
try {
    const parsed = new URL(BASE_URL);
    if (parsed.hostname.startsWith('www.')) {
        allowedOrigins.add(`${parsed.protocol}//${parsed.hostname.slice(4)}`);
    } else if (parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
        allowedOrigins.add(`${parsed.protocol}//www.${parsed.hostname}`);
    }
} catch (_) {
    // Ignore invalid BASE_URL parsing
}

app.use(cors({
    origin(origin, callback) {
        if (!origin || allowedOrigins.has(origin)) {
            return callback(null, true);
        }
        return callback(new Error('Not allowed by CORS'));
    }
}));

app.use(express.json({ limit: '16kb' }));

// Dynamic SEO routes using BASE_URL so robots.txt and sitemap.xml always match the live domain
app.get('/robots.txt', (req, res) => {
    const siteOrigin = BASE_URL.startsWith('http://localhost')
        ? `${req.protocol}://${req.get('host')}`
        : BASE_URL;
    res.type('text/plain').send(
        `User-agent: *\nAllow: /\nDisallow: /api/\n\nSitemap: ${siteOrigin}/sitemap.xml\n`
    );
});

app.get('/sitemap.xml', (req, res) => {
    const siteOrigin = BASE_URL.startsWith('http://localhost')
        ? `${req.protocol}://${req.get('host')}`
        : BASE_URL;
    const lastMod = new Date().toISOString().split('T')[0];
    res.type('application/xml').send(
        `<?xml version="1.0" encoding="UTF-8"?>\n` +
        `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
        `  <url>\n` +
        `    <loc>${siteOrigin}/</loc>\n` +
        `    <lastmod>${lastMod}</lastmod>\n` +
        `    <changefreq>weekly</changefreq>\n` +
        `    <priority>1.0</priority>\n` +
        `  </url>\n` +
        `</urlset>\n`
    );
});

// Block access to private/server files without changing project folder structure
const BLOCKED_FILES = new Set([
    '/server.js',
    '/package.json',
    '/package-lock.json',
    '/submissions.json',
    '/newsletter.json',
    '/readme.md'
]);

app.use((req, res, next) => {
    const normalizedPath = decodeURIComponent(req.path || '').toLowerCase();
    const segments = normalizedPath.split('/').filter(Boolean);
    const hasDotSegment = segments.some(seg => seg.startsWith('.'));
    if (
        hasDotSegment ||
        BLOCKED_FILES.has(normalizedPath) ||
        normalizedPath.startsWith('/node_modules') ||
        normalizedPath.endsWith('.json') ||
        normalizedPath.endsWith('.log')
    ) {
        return res.status(404).send('Not found');
    }
    next();
});

// Serve public static assets with smart cache headers for fast Google Core Web Vitals
app.use(express.static(path.join(__dirname), {
    dotfiles: 'deny',
    maxAge: '7d',
    setHeaders(res, filePath) {
        if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-cache');
        }
    }
}));

// Simple in-memory rate limiting
const rateLimits = new Map();
function checkRateLimit(key, windowMs = 60000, maxRequests = 10) {
    const now = Date.now();
    const record = rateLimits.get(key) || { count: 0, resetTime: now + windowMs };
    if (now > record.resetTime) {
        record.count = 0;
        record.resetTime = now + windowMs;
    }
    record.count++;
    rateLimits.set(key, record);
    return record.count <= maxRequests;
}

// Create email transporter if configured
let emailTransporter = null;
if (SMTP_HOST && SMTP_USER && SMTP_PASS) {
    emailTransporter = nodemailer.createTransport({
        host: SMTP_HOST,
        port: parseInt(SMTP_PORT),
        secure: parseInt(SMTP_PORT) === 465,
        auth: {
            user: SMTP_USER,
            pass: SMTP_PASS
        }
    });
}

async function sendEmailNotification(submission) {
    if (!emailTransporter) {
        console.log('Email not configured. Submission saved to file only.');
        return;
    }
    try {
        const escapeHtml = (str) => str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        await emailTransporter.sendMail({
            from: EMAIL_FROM,
            to: EMAIL_TO,
            subject: `New ${submission.type} Inquiry - ${submission.name}`,
            text: `New ${submission.type} inquiry received:\n\nName: ${submission.name}\nEmail: ${submission.email}\nPhone: ${submission.phone || 'N/A'}\nMessage: ${submission.message}\n\nReceived at: ${submission.createdAt}`,
            html: `<h2>New ${escapeHtml(submission.type)} inquiry</h2><p><strong>Name:</strong> ${escapeHtml(submission.name)}</p><p><strong>Email:</strong> ${escapeHtml(submission.email)}</p><p><strong>Phone:</strong> ${escapeHtml(submission.phone || 'N/A')}</p><p><strong>Message:</strong> ${escapeHtml(submission.message)}</p><p><strong>Received:</strong> ${escapeHtml(submission.createdAt)}</p>`
        });
    } catch (err) {
        console.error('Email notification failed:', err.message);
    }
}

// Create Stripe Checkout Session
app.post('/api/create-checkout-session', async (req, res) => {
    if (!checkRateLimit(req.ip + ':stripe', 60000, 5)) {
        return res.status(429).json({ error: 'Too many requests. Please try again later.' });
    }

    if (!STRIPE_SECRET_KEY) {
        return res.status(503).json({ error: 'Stripe is not configured. Please set STRIPE_SECRET_KEY.' });
    }

    try {
        const stripe = require('stripe')(STRIPE_SECRET_KEY);
        const { amount, name, email } = req.body;
        const amountNum = parseFloat(amount);
        const amountCents = Math.round(amountNum * 100);

        if (!amountNum || isNaN(amountNum) || amountCents < 100 || amountCents > 1000000) {
            return res.status(400).json({ error: 'Amount must be between $1.00 and $10,000.00' });
        }

        const session = await stripe.checkout.sessions.create({
            payment_method_types: ['card'],
            line_items: [{
                price_data: {
                    currency: 'usd',
                    product_data: {
                        name: 'Donation to Rise Together Initiative',
                        description: 'Supporting refugee and host communities in Uganda'
                    },
                    unit_amount: amountCents
                },
                quantity: 1
            }],
            mode: 'payment',
            success_url: `${BASE_URL}/?payment=success`,
            cancel_url: `${BASE_URL}/?payment=cancel`,
            customer_email: email || undefined
        });

        res.json({ url: session.url });
    } catch (err) {
        console.error('Stripe error:', err.message);
        res.status(500).json({ error: 'Payment session creation failed. Please try again.' });
    }
});

// Save contact form submission
app.post('/api/contact', async (req, res) => {
    if (!checkRateLimit(req.ip + ':contact', 60000, 5)) {
        return res.status(429).json({ error: 'Too many requests. Please try again later.' });
    }

    try {
        const { type, name, email, phone, message, website } = req.body;

        // Silent honeypot check: bots fill the hidden "website" field
        if (typeof website === 'string' && website.trim().length > 0) {
            return res.json({ success: true, message: 'Submission received successfully' });
        }

        if (!name || !email || !message) {
            return res.status(400).json({ error: 'Name, email, and message are required' });
        }

        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (typeof email !== 'string' || !emailRegex.test(email.trim())) {
            return res.status(400).json({ error: 'Please enter a valid email address.' });
        }

        // Simple sanitization and length caps
        const sanitize = (str, maxLen = 500) => String(str).replace(/[<>]/g, '').trim().slice(0, maxLen);
        const submission = {
            id: Date.now(),
            type: sanitize(type || 'general', 40),
            name: sanitize(name, 120),
            email: sanitize(email, 160),
            phone: sanitize(phone || '', 40),
            message: sanitize(message, 2000),
            createdAt: new Date().toISOString()
        };

        const filePath = path.join(__dirname, 'submissions.json');
        let submissions = [];
        if (fs.existsSync(filePath)) {
            submissions = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        }
        submissions.push(submission);
        fs.writeFileSync(filePath, JSON.stringify(submissions, null, 2));

        // Send email notification
        await sendEmailNotification(submission);

        res.json({ success: true, message: 'Submission received successfully' });
    } catch (err) {
        console.error('Contact form error:', err.message);
        res.status(500).json({ error: 'Failed to save submission. Please try again.' });
    }
});

// Save newsletter subscription
app.post('/api/newsletter', (req, res) => {
    if (!checkRateLimit(req.ip + ':newsletter', 60000, 5)) {
        return res.status(429).json({ error: 'Too many requests. Please try again later.' });
    }

    try {
        const { website } = req.body || {};
        if (typeof website === 'string' && website.trim().length > 0) {
            return res.json({ success: true, message: 'Thank you for subscribing to Rise Together Initiative updates!' });
        }

        const rawEmail = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase().slice(0, 160) : '';
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!rawEmail || !emailRegex.test(rawEmail)) {
            return res.status(400).json({ error: 'Please enter a valid email address.' });
        }

        const filePath = path.join(__dirname, 'newsletter.json');
        let subscribers = [];
        if (fs.existsSync(filePath)) {
            subscribers = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        }

        const alreadySubscribed = subscribers.some(sub => sub.email === rawEmail);
        if (alreadySubscribed) {
            return res.json({ success: true, message: 'You are already subscribed to RTI updates!' });
        }

        subscribers.push({
            id: Date.now(),
            email: rawEmail,
            subscribedAt: new Date().toISOString()
        });
        fs.writeFileSync(filePath, JSON.stringify(subscribers, null, 2));

        res.json({ success: true, message: 'Thank you for subscribing to Rise Together Initiative updates!' });
    } catch (err) {
        console.error('Newsletter signup error:', err.message);
        res.status(500).json({ error: 'Could not save subscription. Please try again.' });
    }
});

app.listen(PORT, () => {
    console.log(`Server running at http://localhost:${PORT}`);
    console.log('Payment providers:');
    console.log(`  - Stripe: ${STRIPE_SECRET_KEY ? 'configured' : 'NOT CONFIGURED'}`);
    console.log(`  - WhatsApp: available as payment option`);
    console.log(`  - Email: ${emailTransporter ? 'configured' : 'NOT CONFIGURED'}`);
    console.log('Press Ctrl+C to stop');
});
