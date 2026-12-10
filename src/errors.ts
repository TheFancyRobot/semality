import { Data } from "effect";

export class GatewayError extends Data.TaggedError("GatewayError")<{
  status: number;
  code: string;
}> {}
export const failure = (status: number, code: string) =>
  new GatewayError({ status, code });
