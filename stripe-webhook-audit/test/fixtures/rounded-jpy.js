import express from "express";
import Stripe from "stripe";
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const app = express();
const done = new Set();
app.post("/webhook", express.raw({ type: "application/json" }), (req, res) => {
  const event = stripe.webhooks.constructEvent(req.body, req.headers["stripe-signature"], process.env.STRIPE_WEBHOOK_SECRET);
  if (done.has(event.id)) return res.sendStatus(200);
  done.add(event.id);
  if (event.type === "checkout.session.completed") {
    const minor = Math.round(event.data.object.amount_total / 100) * 100;
    console.log(minor);
  }
  res.sendStatus(200);
});
