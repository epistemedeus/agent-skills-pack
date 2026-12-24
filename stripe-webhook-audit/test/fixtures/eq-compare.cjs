const crypto = require("crypto");
const express = require("express");
const app = express();
const seen = new Set();

app.post("/stripe/webhook", express.raw({ type: "application/json" }), (req, res) => {
  const header = req.headers["stripe-signature"];
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=")));
  const expected = crypto.createHmac("sha256", process.env.STRIPE_WEBHOOK_SECRET)
    .update(parts.t + "." + req.body.toString("utf8"))
    .digest("hex");
  if (expected !== parts.v1) return res.status(400).send("bad signature");
  const event = JSON.parse(req.body.toString("utf8"));
  if (seen.has(event.id)) return res.json({ received: true });
  seen.add(event.id);
  if (event.type === "invoice.paid") console.log(event.id);
  res.json({ received: true });
});
