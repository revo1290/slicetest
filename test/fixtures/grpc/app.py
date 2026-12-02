# An orders service on grpcio: its own gRPC API on GRPC_PORT, a REST facade on PORT,
# and two gRPC dependencies: Billing (plaintext, BILLING_ADDR) and Ledger (TLS, ledger.internal:443).
import json, os, sqlite3, sys, tempfile, uuid
from concurrent import futures
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import threading

import grpc
from grpc_tools import protoc

here = os.path.dirname(os.path.abspath(__file__))
out = tempfile.mkdtemp(prefix="orders-pb-")
protos = os.path.join(here, "protos")
files = ["orders/v1/orders.proto", "billing/v1/billing.proto", "common/v1/money.proto", "ledger/v1/ledger.proto"]
include = os.path.join(os.path.dirname(protoc.__file__), "_proto")
if protoc.main(["protoc", f"-I{protos}", f"-I{include}", f"--python_out={out}", f"--grpc_python_out={out}", *files]) != 0:
    sys.exit("protoc failed")
sys.path.insert(0, out)
from orders.v1 import orders_pb2, orders_pb2_grpc  # noqa: E402
from billing.v1 import billing_pb2, billing_pb2_grpc  # noqa: E402
from common.v1 import money_pb2  # noqa: E402
from ledger.v1 import ledger_pb2, ledger_pb2_grpc  # noqa: E402

db = sqlite3.connect(os.environ["DB_PATH"], check_same_thread=False, isolation_level=None)
db.execute("PRAGMA busy_timeout = 5000")
lock = threading.Lock()

billing = billing_pb2_grpc.BillingStub(grpc.insecure_channel(os.environ["BILLING_ADDR"]))
ledger = ledger_pb2_grpc.LedgerStub(grpc.secure_channel("ledger.internal:443", grpc.ssl_channel_credentials()))
AUTH = (("authorization", "Bearer billing-key"),)


class Failure(Exception):
    def __init__(self, code, message):
        self.code, self.message = code, message


def charge(req):
    request = billing_pb2.ChargeRequest(
        customer_id=req["customer_id"], total=money_pb2.Money(currency=req["currency"], amount=req["amount"]),
        card_token=req["card_token"], metadata={"source": "orders"}, tags=["web"],
    )
    # One retry on UNAVAILABLE, as a client library's retry policy would.
    for attempt in range(2):
        try:
            return billing.Charge(request, metadata=AUTH, timeout=2)
        except grpc.RpcError as e:
            if e.code() == grpc.StatusCode.UNAVAILABLE and attempt == 0:
                continue
            raise Failure(grpc.StatusCode.UNAVAILABLE, f"billing: {e.code().name} {e.details()}")


def place(req):
    if req["amount"] <= 0:
        raise Failure(grpc.StatusCode.INVALID_ARGUMENT, "amount must be positive")
    result = charge(req)
    if result.status == billing_pb2.FAILED:
        raise Failure(grpc.StatusCode.FAILED_PRECONDITION, "card declined")
    order_id = "ord_" + uuid.uuid4().hex[:8]
    with lock:
        db.execute("INSERT INTO orders (id, customer_id, amount, currency, status, charge_id) VALUES (?, ?, ?, ?, 'PAID', ?)",
                   (order_id, req["customer_id"], req["amount"], req["currency"], result.id))
    ledger.Record(ledger_pb2.Entry(order_id=order_id, amount=req["amount"], currency=req["currency"]), timeout=2)
    return {"id": order_id, "status": "PAID", "charge_id": result.id, "amount": req["amount"]}


def find(order_id):
    row = db.execute("SELECT id, status, charge_id, amount FROM orders WHERE id = ?", (order_id,)).fetchone()
    if row is None:
        raise Failure(grpc.StatusCode.NOT_FOUND, f"no order {order_id}")
    return {"id": row[0], "status": row[1], "charge_id": row[2], "amount": row[3]}


def answer(context, fn):
    try:
        return orders_pb2.Order(**fn())
    except Failure as f:
        context.abort(f.code, f.message)


class Orders(orders_pb2_grpc.OrdersServicer):
    def PlaceOrder(self, request, context):
        return answer(context, lambda: place({"customer_id": request.customer_id, "amount": request.amount, "currency": request.currency or "JPY", "card_token": request.card_token}))

    def GetOrder(self, request, context):
        return answer(context, lambda: find(request.id))

    def CancelOrder(self, request, context):
        def cancel():
            order = find(request.id)
            billing.Refund(billing_pb2.RefundRequest(charge_id=order["charge_id"]), metadata=AUTH, timeout=2)
            db.execute("UPDATE orders SET status = 'CANCELLED' WHERE id = ?", (request.id,))
            return {**order, "status": "CANCELLED"}
        return answer(context, cancel)

    def TrackOrder(self, request, context):
        try:
            order = find(request.id)
        except Failure as f:
            context.abort(f.code, f.message)
        for event in billing.WatchCharge(billing_pb2.WatchChargeRequest(charge_id=order["charge_id"]), metadata=AUTH, timeout=5):
            yield orders_pb2.OrderUpdate(status=billing_pb2.ChargeStatus.Name(event.status))


class Http(BaseHTTPRequestHandler):
    def log_message(self, *args): pass

    def send(self, status, body):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self.send(200, {"ok": True})

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        try:
            self.send(201, place({"currency": "JPY", "card_token": "", **body}))
        except Failure as f:
            self.send(422 if f.code != grpc.StatusCode.UNAVAILABLE else 503, {"error": f.message})


server = grpc.server(futures.ThreadPoolExecutor(max_workers=8))
orders_pb2_grpc.add_OrdersServicer_to_server(Orders(), server)
server.add_insecure_port(f"127.0.0.1:{os.environ['GRPC_PORT']}")
server.start()
http = ThreadingHTTPServer(("127.0.0.1", int(os.environ["PORT"])), Http)
print("app ready", flush=True)
http.serve_forever()
