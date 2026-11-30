'use strict';
// Signed PTO request forms, kept in a private S3 bucket (PDF_BUCKET).
// Files are never public: the app hands out a short-lived signed link to
// people who are allowed to see the request.

const crypto = require('crypto');

const MAX_BYTES = 4 * 1024 * 1024; // API Gateway + Lambda cap the request body at ~6 MB (base64 adds a third)
const LINK_SECONDS = 300;

class PdfError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

let s3;
function client() {
  if (!s3) {
    const { S3Client } = require('@aws-sdk/client-s3');
    s3 = new S3Client({ region: process.env.AWS_REGION || 'us-east-1' });
  }
  return s3;
}

function bucket() {
  if (!process.env.PDF_BUCKET) throw new PdfError('PDF storage is not configured.', 503);
  return process.env.PDF_BUCKET;
}

// Turns the base64 the browser sends into bytes and checks it is really a PDF.
function decode(base64) {
  if (typeof base64 !== 'string' || !base64) throw new PdfError('No PDF was sent.');
  const buf = Buffer.from(base64, 'base64');
  if (buf.length > MAX_BYTES) throw new PdfError(`That PDF is ${(buf.length / 1048576).toFixed(1)} MB. The limit is 4 MB.`);
  if (buf.subarray(0, 5).toString('latin1') !== '%PDF-') throw new PdfError('That file is not a PDF.');
  return buf;
}

// Stores the PDF and returns its key. Keys never reuse a name, so replacing a
// file keeps the old one in the bucket.
async function save(userId, base64) {
  const body = decode(base64);
  const key = `requests/user-${parseInt(userId)}/${new Date().toISOString().slice(0, 10)}-${crypto.randomUUID()}.pdf`;
  const { PutObjectCommand } = require('@aws-sdk/client-s3');
  await client().send(new PutObjectCommand({
    Bucket: bucket(), Key: key, Body: body,
    ContentType: 'application/pdf', ServerSideEncryption: 'AES256',
  }));
  return key;
}

// A link that opens the PDF in the browser for the next few minutes.
async function link(key, filename = 'pto-request.pdf') {
  const { GetObjectCommand } = require('@aws-sdk/client-s3');
  const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
  const safe = filename.replace(/[^A-Za-z0-9 ._-]/g, '');
  return getSignedUrl(client(), new GetObjectCommand({
    Bucket: bucket(), Key: key,
    ResponseContentType: 'application/pdf',
    ResponseContentDisposition: `inline; filename="${safe}"`,
  }), { expiresIn: LINK_SECONDS });
}

module.exports = { save, link, decode, PdfError, MAX_BYTES };
