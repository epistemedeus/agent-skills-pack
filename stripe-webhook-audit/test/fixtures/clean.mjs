import express from "express";
import Stripe from "stripe";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const app = express();
const processedEvents = new Set();

// Webhook route gets the raw body before the global JSON parser.
app.post("/webhook", express.raw({ type: "application/json" }), async (req, res) => {
  const sig = req.headers["stripe-signature"];
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    return res.status(400).send("bad signature");
  }
  if (processedEvents.has(event.id)) return res.json({ received: true, duplicate: true });
  processedEvents.add(event.id);

  switch (event.type) {
    case "checkout.session.completed": {
      const session = event.data.object;
      const totalMinor = session.amount_total;
      await fulfill(session.id, totalMinor);
      break;
    }
    case "invoice.paid": {
      const invoice = event.data.object;
      await recordInvoice(invoice.id, invoice.amount_paid);
      break;
    }
  }
  res.json({ received: true });
});

app.use(express.json());
app.listen(3000);
