from flask import Flask, request, jsonify

app = Flask(__name__)

@app.route("/stripe-webhook", methods=["POST"])
def stripe_webhook():
    event = request.get_json()
    if event["type"] == "checkout.session.completed":
        fulfill(event["data"]["object"])
    return jsonify(received=True)
