// An orders service on @grpc/grpc-js, built from its own copies of the .proto files, which have drifted from the contract.
import path from "node:path";
import grpc from "@grpc/grpc-js";
import loader from "@grpc/proto-loader";

const here = import.meta.dirname;
const load = (file) => grpc.loadPackageDefinition(loader.loadSync(path.join(here, "app-protos", file), { includeDirs: [path.join(here, "../grpc/protos")], keepCase: true, longs: Number, enums: String, defaults: true }));
const { orders } = load("orders.proto");
const { billing } = load("billing.proto");
const client = new billing.v1.Billing(process.env.BILLING_ADDR, grpc.credentials.createInsecure());
const auth = () => {
  const md = new grpc.Metadata();
  md.set("authorization", "Bearer billing-key");
  return md;
};

const server = new grpc.Server();
server.addService(orders.v1.Orders.service, {
  PlaceOrder({ request }, done) {
    const method = request.customer_id === "pre-auth" ? "Authorize" : "Charge";
    client[method]({ customer_id: request.customer_id, total: { currency: "JPY", amount: request.amount } }, auth(), { deadline: Date.now() + 2000 }, (err, payment) => {
      if (err) return done({ code: grpc.status.UNAVAILABLE, details: `billing: ${err.details}` });
      done(null, { id: "ord_1", status: "PAID", charge_id: payment.id, amount: String(request.amount) });
    });
  },
  GetOrder(_, done) {
    done({ code: grpc.status.NOT_FOUND, details: "no such order" });
  },
  TrackOrder(call) {
    call.end();
  },
  CancelOrder(_, done) {
    done({ code: grpc.status.UNIMPLEMENTED, details: "not yet" });
  },
});
server.bindAsync(`127.0.0.1:${process.env.PORT}`, grpc.ServerCredentials.createInsecure(), (err) => {
  if (err) throw err;
});
