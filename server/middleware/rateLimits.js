import { rateLimit } from 'express-rate-limit'

function createAuthRateLimit(limit, error) {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, error },
  })
}

export const registrationRateLimit = createAuthRateLimit(
  5,
  'Too many registration attempts. Please try again in 15 minutes.'
)
export const loginRateLimit = createAuthRateLimit(
  10,
  'Too many sign-in attempts. Please try again in 15 minutes.'
)
export const forgotPasswordRateLimit = createAuthRateLimit(
  3,
  'Too many password reset requests. Please try again in 15 minutes.'
)
export const otpVerificationRateLimit = createAuthRateLimit(
  5,
  'Too many verification attempts. Please try again in 15 minutes.'
)
export const passwordResetRateLimit = createAuthRateLimit(
  5,
  'Too many password reset attempts. Please try again in 15 minutes.'
)
