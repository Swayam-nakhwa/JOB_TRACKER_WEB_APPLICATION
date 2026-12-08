import { createHmac, randomInt } from 'node:crypto'
import { getJwtSecret } from '../middleware/auth.js'

export function generateOtp() {
  return randomInt(100000, 1000000).toString()
}

export function hashOtp(otp) {
  return createHmac('sha256', getJwtSecret()).update(`password-reset:${otp}`).digest('hex')
}
