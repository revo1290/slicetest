# A Flask app outside app.py / wsgi.py, where `flask run` alone finds nothing: init has to name the module.
python3 -m venv .venv
printf 'flask\n' > requirements.txt
.venv/bin/pip -q install -r requirements.txt
cat > main.py <<'E'
from flask import Flask, jsonify, request
api = Flask(__name__)
@api.get("/")
def home():
    return jsonify(ok=True)
@api.post("/echo")
def echo():
    return jsonify(request.json), 201
E
