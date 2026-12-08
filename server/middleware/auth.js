import jwt from 'jsonwebtoken'
import process from 'node:process'

export function getJwtSecret() {
  const secret = process.env.JWT_SECRET
  if (!secret || !secret.trim()) {
    throw new Error('JWT_SECRET must be configured before authentication can be used.')
  }
  return secret
}

export function authMiddleware(req, res, next) {
  const authHeader = req.headers.authorization
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ success: false, error: 'Authorization token required.' })
  }

  const token = authHeader.split(' ')[1]
  let secret

  try {
    secret = getJwtSecret()
  } catch (err) {
    return next(err)
  }

  try {
    const decoded = jwt.verify(token, secret)
    req.user = decoded
    next()
  } catch {
    return res.status(401).json({ success: false, error: 'Invalid or expired session token. Please sign in again.' })
  }
}

export function generateToken(user) {
  return jwt.sign(
    {
      id: user._id ? user._id.toString() : user.id,
      email: user.email,
      name: user.name,
    },
    getJwtSecret(),
    { expiresIn: '7d' }
  )
}
