import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { getPasswordValidationError } from '../shared/passwordValidation.js'
import { generateOtp, hashOtp } from '../server/utils/otp.js'
import { getJwtSecret } from '../server/middleware/auth.js'
import { Job } from '../server/models/Job.js'

const originalCwd = process.cwd()
const originalEnv = {
  NODE_ENV: process.env.NODE_ENV,
  MONGODB_URI: process.env.MONGODB_URI,
  JWT_SECRET: process.env.JWT_SECRET,
  GMAIL_USER: process.env.GMAIL_USER,
  GMAIL_APP_PASSWORD: process.env.GMAIL_APP_PASSWORD,
}

let tempDir
let server
let baseUrl

before(async () => {
  tempDir = await mkdtemp(path.join(os.tmpdir(), 'job-tracker-security-test-'))
  process.chdir(tempDir)
  process.env.NODE_ENV = 'test'
  process.env.MONGODB_URI = ''
  process.env.JWT_SECRET = 'test-only-secret-that-is-long-enough-for-hmac'
  delete process.env.GMAIL_USER
  delete process.env.GMAIL_APP_PASSWORD

  const { default: app } = await import('../index.js')
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve)
  })
  baseUrl = `http://127.0.0.1:${server.address().port}`
})

after(async () => {
  if (server) {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve())
    })
  }
  process.chdir(originalCwd)
  await rm(tempDir, { recursive: true, force: true })

  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

async function request(endpoint, { method = 'GET', token, body } = {}) {
  const headers = {}
  if (token) headers.Authorization = `Bearer ${token}`
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const response = await fetch(`${baseUrl}${endpoint}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { response, data: await response.json() }
}

test('enforces password boundaries and generates opaque OTP hashes', () => {
  assert.match(getPasswordValidationError('short-pass'), /at least 12/)
  assert.equal(getPasswordValidationError('this-is-a-valid-password'), '')
  assert.equal(getPasswordValidationError(`${'a'.repeat(70)}é`), '')
  assert.match(getPasswordValidationError(`${'a'.repeat(71)}é`), /72 bytes/)

  const otp = generateOtp()
  assert.match(otp, /^\d{6}$/)
  assert.notEqual(hashOtp(otp), otp)
  assert.equal(hashOtp(otp), hashOtp(otp))
})

test('requires a non-empty JWT secret', () => {
  const secret = process.env.JWT_SECRET
  process.env.JWT_SECRET = '  '
  assert.throws(getJwtSecret, /JWT_SECRET must be configured/)
  process.env.JWT_SECRET = secret
})

test('Mongoose accepts only the application status values', async () => {
  const job = new Job({
    userId: '507f1f77bcf86cd799439011',
    CompanyName: 'Example Co',
    JobRole: 'Engineer',
    Status: 'Offered',
  })
  await assert.doesNotReject(job.validate())

  job.Status = 'Offer'
  await assert.rejects(job.validate(), /`Offer` is not a valid enum value/)
})

test('registration, authenticated job CRUD, and password reset fail-closed behavior', async () => {
  const weakPassword = await request('/api/auth/register', {
    method: 'POST',
    body: { name: 'Test User', email: 'test@example.com', password: 'short-pass' },
  })
  assert.equal(weakPassword.response.status, 400)

  const registration = await request('/api/auth/register', {
    method: 'POST',
    body: { name: 'Test User', email: 'test@example.com', password: 'a-valid-test-password' },
  })
  assert.equal(registration.response.status, 201)
  assert.ok(registration.data.token)

  const created = await request('/api/jobs', {
    method: 'POST',
    token: registration.data.token,
    body: { CompanyName: 'Example Co', JobRole: 'Engineer', Status: 'Offered' },
  })
  assert.equal(created.response.status, 201)
  assert.equal(created.data.job.Status, 'Offered')

  const updated = await request(`/api/jobs/${created.data.job.id}`, {
    method: 'PUT',
    token: registration.data.token,
    body: { Status: 'Interview' },
  })
  assert.equal(updated.response.status, 200)
  assert.equal(updated.data.job.Status, 'Interview')

  const otherRegistration = await request('/api/auth/register', {
    method: 'POST',
    body: { name: 'Other User', email: 'other@example.com', password: 'another-valid-password' },
  })
  assert.equal(otherRegistration.response.status, 201)

  const otherJobs = await request('/api/jobs', { token: otherRegistration.data.token })
  assert.deepEqual(otherJobs.data.jobs, [])

  const unauthorizedUpdate = await request(`/api/jobs/${created.data.job.id}`, {
    method: 'PUT',
    token: otherRegistration.data.token,
    body: { Status: 'Rejected' },
  })
  assert.equal(unauthorizedUpdate.response.status, 404)

  const persistedJobs = await request('/api/jobs', { token: registration.data.token })
  assert.equal(persistedJobs.data.jobs[0].Status, 'Interview')

  const deleted = await request(`/api/jobs/${created.data.job.id}`, {
    method: 'DELETE',
    token: registration.data.token,
  })
  assert.equal(deleted.response.status, 200)

  const unauthorizedDelete = await request(`/api/jobs/${created.data.job.id}`, {
    method: 'DELETE',
    token: otherRegistration.data.token,
  })
  assert.equal(unauthorizedDelete.response.status, 404)

  const reset = await request('/api/auth/forgot-password', {
    method: 'POST',
    body: { email: 'test@example.com' },
  })
  assert.equal(reset.response.status, 503)
  assert.equal(Object.hasOwn(reset.data, 'otp'), false)
})

test('limits repeated login attempts', async () => {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const result = await request('/api/auth/login', {
      method: 'POST',
      body: { email: 'missing@example.com', password: 'wrong-password' },
    })
    assert.equal(result.response.status, 401)
  }

  const limited = await request('/api/auth/login', {
    method: 'POST',
    body: { email: 'missing@example.com', password: 'wrong-password' },
  })
  assert.equal(limited.response.status, 429)
})
