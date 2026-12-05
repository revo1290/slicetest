/** A message type of the loaded files: protobufjs's `Type` inside, opaque here so the declarations don't need protobufjs. */
export interface MessageType {
  readonly fullName: string;
  readonly name: string;
}
