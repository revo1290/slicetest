import { kindsOf, type Step, type StepKind } from "../step.js";
import { grpcAction, requestAction, submitAction } from "./calls.js";
import { changesAction, dbAction, insertAction, makeAction, sqlAction } from "./data.js";
import { checkpointAction, logAction, mailAction, setAction, snapshotAction, useAction } from "./flow.js";
import type { Action, StepOf } from "./shared.js";
import { chaosAction, orderAction, receivedAction, stubAction } from "./stubs.js";

const ACTIONS: { [K in StepKind]: Action<StepOf<K>> } = {
  stub: stubAction,
  request: requestAction,
  submit: submitAction,
  insert: insertAction,
  sql: sqlAction,
  db: dbAction,
  received: receivedAction,
  grpc: grpcAction,
  changes: changesAction,
  log: logAction,
  checkpoint: checkpointAction,
  set: setAction,
  order: orderAction,
  snapshot: snapshotAction,
  mail: mailAction,
  make: makeAction,
  chaos: chaosAction,
  use: useAction,
};

// The parser has checked that a step is exactly one kind.
export function actionFor(step: Step): Action<Step> {
  return ACTIONS[kindsOf(step)[0]!] as unknown as Action<Step>;
}
