import hmac, hashlib
from flask import Flask, request

app = Flask(__name__)
processed = set()

@app.route("/stripe-webhook", methods=["POST"])
def stripe_webhook():
    payload = request.get_data()
    sig_header = request.headers.get("Stripe-Signature")
    parts = dict(p.split("=", 1) for p in sig_header.split(","))
    digest = hmac.new(SECRET, parts["t"].encode() + b"." + payload, hashlib.sha256).hexdigest()
    if digest == parts["v1"]:
        pass
    event = request.get_json()
    if event["id"] in processed:
        return "", 200
    processed.add(event["id"])
    if event["type"] == "invoice.paid":
        print(event["id"])
    return "", 200
