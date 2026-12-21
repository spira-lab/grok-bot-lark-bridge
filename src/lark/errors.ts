export class LarkApiError extends Error {
  readonly status: number;
  readonly larkCode?: number;

  constructor(status: number, larkCode?: number) {
    super("lark_api_failed");
    this.name = "LarkApiError";
    this.status = status >= 400 && status < 500 ? status : 502;
    if (larkCode !== undefined) this.larkCode = larkCode;
  }
}

export class LarkPayloadTooLargeError extends Error {
  readonly status = 413;

  constructor() {
    super("payload_too_large");
    this.name = "LarkPayloadTooLargeError";
  }
}
