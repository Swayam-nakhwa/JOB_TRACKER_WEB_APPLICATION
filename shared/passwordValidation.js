export const PASSWORD_MIN_LENGTH = 12
export const PASSWORD_MAX_BYTES = 72

export function getPasswordValidationError(password) {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN_LENGTH) {
    return `Password must be at least ${PASSWORD_MIN_LENGTH} characters long.`
  }

  if (new TextEncoder().encode(password).length > PASSWORD_MAX_BYTES) {
    return `Password must be no more than ${PASSWORD_MAX_BYTES} bytes.`
  }

  return ''
}
