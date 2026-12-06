export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
export const conflict = () => new HttpError(409, 'control_changed', 'Control changed; obtain the current generation before submitting a new action.');
