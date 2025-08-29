// init project
const express = require("express");
const bp = require("body-parser");
const { Pool } = require("pg");
const AWS = require("aws-sdk");
const multer = require("multer");
const multerS3 = require("multer-s3");
const querystring = require("querystring");
const admin = require("firebase-admin");
require("dotenv").config();

// ---------- Firebase Admin (ưu tiên ENV JSON, fallback file) ----------
let initialized = false;
try {
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    const service = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    admin.initializeApp({ credential: admin.credential.cert(service) });
    initialized = true;
  }
} catch (e) {}
if (!initialized) {
  // Fallback local file (đừng commit file này lên GitHub)
  const serviceAccount = require("./serviceAccountKey.json");
  admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
}

// ---------- App config ----------
const app = express();
app.use(bp.json());
app.use(bp.urlencoded({ extended: true }));

const port = process.env.PORT || 3000;

// ---------- Postgres (Neon) ----------
const pool = new Pool({
  connectionString: process.env.DB_URL, // Neon DSN
  ssl: { rejectUnauthorized: false },
});

// ---------- DigitalOcean Spaces (S3-compatible) ----------
const spacesEndpoint = new AWS.Endpoint(process.env.DO_SPACES_ENDPOINT); // https://sgp1.digitaloceanspaces.com
const s3 = new AWS.S3({
  region: process.env.DO_SPACES_REGION || "sgp1", // FIX: dùng sgp1 thay vì nyc3
  endpoint: spacesEndpoint,
  accessKeyId: process.env.DO_SPACES_KEY,
  secretAccessKey: process.env.DO_SPACES_SECRET,
  s3ForcePathStyle: false,
  signatureVersion: "v4",
});

// ---------- Helpers ----------
const fetchUserInfo = async (token) => {
  try {
    const decoded = await admin.auth().verifyIdToken(token);
    const uid = decoded.uid;

    // get or create user
    let res = await pool.query('SELECT * FROM public."User" WHERE uuid=$1', [uid]);
    if (!res.rows?.length) {
      try {
        res = await pool.query(
          'INSERT INTO public."User" (uuid) VALUES ($1) RETURNING *',
          [uid]
        );
      } catch {
        res = await pool.query('SELECT * FROM public."User" WHERE uuid=$1', [uid]);
      }
    }
    return res.rows;
  } catch (error) {
    console.log("fetchUserInfo error:", error);
    return [];
  }
};

// ---------- Routes ----------
app.get("/health", (req, res) => {
  res.json({
    ok: true,
    time: new Date().toISOString(),
    hasura: process.env.HASURA_GRAPHQL_ENDPOINT || null,
    bucket: process.env.DO_SPACES_NAME || null,
  });
});

// Hasura auth webhook (sample)
app.get("/", async (req, res) => {
  try {
    let token = (req.get("Authorization") || "").replace(/^Bearer\s/, "");
    const users = await fetchUserInfo(token);

    let vars = {};
    if (users.length > 0) {
      vars = { "X-Hasura-Role": "user", "X-Hasura-User-Id": `${users[0].id}` };
    }
    res.json(vars);
  } catch (error) {
    res.json({ error: String(error) });
  }
});

app.get("/webhook", async (req, res) => {
  let token = (req.get("Authorization") || "").replace(/^Bearer\s/, "");
  const users = await fetchUserInfo(token);
  let vars = {};
  if (users.length > 0) {
    vars = { "X-Hasura-Role": "user", "X-Hasura-User-Id": `${users[0].id}` };
  }
  res.json(vars);
});

// Upload via multer-s3 → bucket/APP_PREFIX/originalname
const upload = multer({
  storage: multerS3({
    s3,
    bucket: process.env.DO_SPACES_NAME, // 7wall
    acl: "public-read",
    key: function (req, file, cb) {
      const prefix = (process.env.DO_SPACES_NAME_APP || "wallpaper").replace(/^\/+|\/+$/g, "");
      const safeName = `${Date.now()}_${file.originalname}`; // tránh trùng tên
      cb(null, `${prefix}/${safeName}`);
    },
  }),
}).array("file", 1);

app.post("/upload_file", (req, res) => {
  upload(req, res, function (error) {
    if (error) {
      console.log("upload error:", error);
      return res.status(400).json({ statusCode: 400, error: "upload_failed" });
    }
    res.json({ statusCode: 200, link: req.files[0].location });
  });
});

app.post("/delete_file", (req, res) => {
  try {
    const linkImage = req.body.linkImage || "";
    const url = new URL(linkImage);
    // key = phần sau domain bucket
    const key = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
    s3.deleteObject({ Bucket: process.env.DO_SPACES_NAME, Key: key }, (err) => {
      if (err) {
        console.log("delete error:", err);
        return res.status(400).json({ statusCode: 400 });
      }
      res.json({ statusCode: 200 });
    });
  } catch (e) {
    res.status(400).json({ statusCode: 400 });
  }
});

// ---------- Export for Vercel or listen locally ----------
if (process.env.VERCEL) {
  // Trên Vercel: export app (serverless)
  module.exports = app;
} else {
  // Local: chạy cổng PORT
  app.listen(port, () => console.log("Listening on port " + port));
}
