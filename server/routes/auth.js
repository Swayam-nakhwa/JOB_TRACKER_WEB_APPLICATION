import express from 'express'
import bcrypt from 'bcryptjs'
import nodemailer from 'nodemailer'
import process from 'node:process'
import { getPasswordValidationError } from '../../shared/passwordValidation.js'
import { User } from '../models/User.js'
import { Otp } from '../models/Otp.js'
import { getIsMongoConnected, fallbackStore } from '../db.js'
import { authMiddleware, generateToken } from '../middleware/auth.js'
import {
  forgotPasswordRateLimit,
  loginRateLimit,
  otpVerificationRateLimit,
  passwordResetRateLimit,
  registrationRateLimit,
} from '../middleware/rateLimits.js'
import { generateOtp, hashOtp } from '../utils/otp.js'

const router = express.Router()

// Helper to format safe user object without password
function sanitizeUser(user) {
  const id = user._id ? user._id.toString() : user.id
  return {
    id,
    name: user.name,
    email: user.email,
    avatar: user.avatar || `https://api.dicebear.com/7.x/avataaars/svg?seed=${encodeURIComponent(user.name)}`,
    createdAt: user.createdAt,
  }
}

// ── REGISTER (with bcrypt hashing) ───────────────────────────────────
router.post('/register', registrationRateLimit, async (req, res) => {
  try {
    const { name, email, password } = req.body ?? {}

    if (typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ success: false, error: 'Full name is required.' })
    }
    if (typeof email !== 'string' || !email.includes('@')) {
      return res.status(400).json({ success: false, error: 'A valid email address is required.' })
    }
    const passwordError = getPasswordValidationError(password)
    if (passwordError) {
      return res.status(400).json({ success: false, error: passwordError })
    }

    const cleanEmail = email.trim().toLowerCase()

    // 1. Hash the password with bcrypt (10 salt rounds)
    const salt = await bcrypt.genSalt(10)
    const hashedPassword = await bcrypt.hash(password, salt)

    if (getIsMongoConnected()) {
      const existing = await User.findOne({ email: cleanEmail })
      if (existing) {
        return res.status(400).json({ success: false, error: 'An account with this email already exists.' })
      }

      const avatar = `https://api.dicebear.com/7.x/avataaars/svg?seed=${encodeURIComponent(name.trim())}`
      const newUser = await User.create({
        name: name.trim(),
        email: cleanEmail,
        password: hashedPassword,
        avatar,
      })

      const token = generateToken(newUser)
      return res.status(201).json({
        success: true,
        token,
        user: sanitizeUser(newUser),
      })
    } else {
      // Resilient fallback store
      const users = fallbackStore.getUsers()
      if (users.some((u) => u.email.toLowerCase() === cleanEmail)) {
        return res.status(400).json({ success: false, error: 'An account with this email already exists.' })
      }

      const newUser = {
        id: `user_${Date.now()}`,
        name: name.trim(),
        email: cleanEmail,
        password: hashedPassword,
        avatar: `https://api.dicebear.com/7.x/avataaars/svg?seed=${encodeURIComponent(name.trim())}`,
        createdAt: new Date().toISOString(),
      }

      users.push(newUser)
      fallbackStore.saveUsers(users)

      const token = generateToken(newUser)
      return res.status(201).json({
        success: true,
        token,
        user: sanitizeUser(newUser),
      })
    }
  } catch (err) {
    console.error('Registration error:', err)
    return res.status(500).json({ success: false, error: 'Internal server error during registration.' })
  }
})

// ── LOGIN (with bcrypt comparison) ──────────────────────────────────
router.post('/login', loginRateLimit, async (req, res) => {
  try {
    const { email, password } = req.body ?? {}

    if (typeof email !== 'string' || !email || typeof password !== 'string' || !password) {
      return res.status(400).json({ success: false, error: 'Email and password are required.' })
    }

    const cleanEmail = email.trim().toLowerCase()

    let user = null
    if (getIsMongoConnected()) {
      user = await User.findOne({ email: cleanEmail })
    } else {
      const users = fallbackStore.getUsers()
      user = users.find((u) => u.email.toLowerCase() === cleanEmail)
    }

    if (!user) {
      return res.status(401).json({
        success: false,
        error: 'Invalid email or password. Please verify your credentials or register an account.',
      })
    }

    // Compare provided password with bcrypt hashed password in database
    const isMatch = await bcrypt.compare(password, user.password)
    if (!isMatch) {
      return res.status(401).json({
        success: false,
        error: 'Invalid email or password. Please verify your credentials.',
      })
    }

    const token = generateToken(user)
    return res.json({
      success: true,
      token,
      user: sanitizeUser(user),
    })
  } catch (err) {
    console.error('Login error:', err)
    return res.status(500).json({ success: false, error: 'Internal server error during sign in.' })
  }
})

// ── CURRENT AUTHENTICATED USER ─────────────────────────────────────
router.get('/me', authMiddleware, async (req, res) => {
  try {
    let user = null
    if (getIsMongoConnected()) {
      user = await User.findById(req.user.id)
    } else {
      const users = fallbackStore.getUsers()
      user = users.find((u) => u.id === req.user.id)
    }

    if (!user) {
      return res.status(404).json({ success: false, error: 'User profile not found.' })
    }

    return res.json({ success: true, user: sanitizeUser(user) })
  } catch (err) {
    console.error('Get profile error:', err)
    return res.status(500).json({ success: false, error: 'Failed to fetch user profile.' })
  }
})

// ── FORGOT PASSWORD (generate OTP & dispatch) ──────────────────────
router.post('/forgot-password', forgotPasswordRateLimit, async (req, res) => {
  try {
    const { email } = req.body ?? {}
    if (typeof email !== 'string' || !email.includes('@')) {
      return res.status(400).json({ success: false, error: 'Valid email is required.' })
    }

    const cleanEmail = email.trim().toLowerCase()
    const gmailUser = process.env.GMAIL_USER
    const gmailPass = process.env.GMAIL_APP_PASSWORD

    if (!gmailUser || !gmailPass) {
      return res.status(503).json({
        success: false,
        error: 'Password reset email is not configured. Please contact the site administrator.',
      })
    }

    let userExists = false
    if (getIsMongoConnected()) {
      userExists = await User.exists({ email: cleanEmail })
    } else {
      const users = fallbackStore.getUsers()
      userExists = users.some((u) => u.email.toLowerCase() === cleanEmail)
    }

    const message = 'If an account exists for this email, a verification code has been sent.'
    if (!userExists) {
      return res.json({
        success: true,
        email: cleanEmail,
        deliveredViaRealEmail: true,
        message,
      })
    }

    const otp = generateOtp()
    const otpHash = hashOtp(otp)
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000) // 10 minutes

    try {
      const transporter = nodemailer.createTransport({
        service: 'gmail',
        auth: { user: gmailUser, pass: gmailPass },
      })

      await transporter.sendMail({
        from: `"Job Application Tracker" <${gmailUser}>`,
        to: cleanEmail,
        subject: 'Your Password Reset Verification Code (OTP)',
        html: `
          <div style="font-family: Arial, sans-serif; max-width: 500px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 12px;">
            <h2 style="color: #4f46e5; margin-bottom: 12px;">Password Reset Verification</h2>
            <p>You requested to reset your password. Use the verification code below:</p>
            <div style="font-size: 32px; font-weight: bold; letter-spacing: 6px; color: #059669; padding: 16px 0; font-family: monospace;">
              ${otp}
            </div>
            <p style="color: #64748b; font-size: 12px;">This code will expire in 10 minutes. If you did not request this, you can ignore this email.</p>
          </div>
        `,
      })
    } catch (mailErr) {
      console.error('SMTP dispatch failed:', mailErr.message)
      return res.status(503).json({
        success: false,
        error: 'Could not send the verification email. Please try again later.',
      })
    }

    if (getIsMongoConnected()) {
      await Otp.deleteMany({ email: cleanEmail })
      await Otp.create({ email: cleanEmail, otpHash, expiresAt })
    } else {
      const otps = fallbackStore.getOtps().filter((o) => o.email !== cleanEmail)
      otps.push({ email: cleanEmail, otpHash, expiresAt: expiresAt.toISOString() })
      fallbackStore.saveOtps(otps)
    }

    return res.json({
      success: true,
      email: cleanEmail,
      deliveredViaRealEmail: true,
      message,
    })
  } catch (err) {
    console.error('Forgot password error:', err)
    return res.status(500).json({ success: false, error: 'Failed to process password reset request.' })
  }
})

// ── VERIFY OTP ─────────────────────────────────────────────────────
router.post('/verify-otp', otpVerificationRateLimit, async (req, res) => {
  try {
    const { email, otp } = req.body ?? {}
    if (typeof email !== 'string' || !email || typeof otp !== 'string' || !/^\d{6}$/.test(otp)) {
      return res.status(400).json({ success: false, error: 'Email and OTP code are required.' })
    }

    const cleanEmail = email.trim().toLowerCase()
    const cleanOtp = otp.toString().trim()
    const otpHash = hashOtp(cleanOtp)
    const now = new Date()

    let record = null
    if (getIsMongoConnected()) {
      record = await Otp.findOne({ email: cleanEmail, otpHash, expiresAt: { $gt: now } })
    } else {
      const otps = fallbackStore.getOtps()
      record = otps.find((o) =>
        o.email === cleanEmail &&
        o.otpHash === otpHash &&
        new Date(o.expiresAt) > now
      )
    }

    if (!record) {
      return res.status(400).json({ success: false, error: 'Invalid or expired verification code.' })
    }

    return res.json({ success: true, message: 'Code verified successfully.' })
  } catch (err) {
    console.error('Verify OTP error:', err)
    return res.status(500).json({ success: false, error: 'Failed to verify code.' })
  }
})

// ── RESET PASSWORD (with bcrypt hashing) ───────────────────────────
router.post('/reset-password', passwordResetRateLimit, async (req, res) => {
  try {
    const { email, otp, newPassword } = req.body ?? {}
    if (typeof email !== 'string' || !email ||
      typeof otp !== 'string' || !/^\d{6}$/.test(otp) ||
      typeof newPassword !== 'string') {
      return res.status(400).json({ success: false, error: 'Email, OTP, and new password are required.' })
    }
    const passwordError = getPasswordValidationError(newPassword)
    if (passwordError) {
      return res.status(400).json({ success: false, error: passwordError })
    }

    const cleanEmail = email.trim().toLowerCase()
    const cleanOtp = otp.toString().trim()
    const otpHash = hashOtp(cleanOtp)
    const now = new Date()

    if (getIsMongoConnected()) {
      const record = await Otp.findOneAndDelete({
        email: cleanEmail,
        otpHash,
        expiresAt: { $gt: now },
      })
      if (!record) {
        return res.status(400).json({ success: false, error: 'Invalid or expired verification code.' })
      }

      const result = await User.updateOne({ email: cleanEmail }, { $set: { password: await bcrypt.hash(newPassword, 10) } })
      if (!result.matchedCount) {
        return res.status(404).json({ success: false, error: 'User account not found.' })
      }
    } else {
      const otps = fallbackStore.getOtps()
      const recordIndex = otps.findIndex((o) =>
        o.email === cleanEmail &&
        o.otpHash === otpHash &&
        new Date(o.expiresAt) > now
      )
      if (recordIndex === -1) {
        return res.status(400).json({ success: false, error: 'Invalid or expired verification code.' })
      }
      otps.splice(recordIndex, 1)
      fallbackStore.saveOtps(otps)
      const users = fallbackStore.getUsers()
      const user = users.find((u) => u.email.toLowerCase() === cleanEmail)
      if (!user) {
        return res.status(404).json({ success: false, error: 'User account not found.' })
      }
      user.password = await bcrypt.hash(newPassword, 10)
      fallbackStore.saveUsers(users)
    }

    return res.json({ success: true, message: 'Password has been reset successfully.' })
  } catch (err) {
    console.error('Reset password error:', err)
    return res.status(500).json({ success: false, error: 'Failed to reset password.' })
  }
})

export default router
