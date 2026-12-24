import express from "express";
import Stripe from "stripe";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const app = express();
app.use(express.json());

app.post("/webhook", async (req, res) => {
  const sig = req.headers["stripe-signature"];
  const event = stripe.webhooks.constructEvent(JSON.stringify(req.body), sig, process.env.STRIPE_WEBHOOK_SECRET);

  if (event.type === "checkout.session.completed") {
    const session = event.data.object;
    const dollars = session.amount_total / 100;
    const cents = dollars * 100;
    await fulfill(session.id, dollars, cents);
  }
  if (event.type === "payment_intent.succeeded") {
    const fee = event.data.object.amount_received * 0.029;
    await recordFee(fee);
  }
  res.json({ received: true });
});

app.listen(3000);
