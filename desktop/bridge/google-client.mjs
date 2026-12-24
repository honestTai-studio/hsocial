// The Google sign-in app registered for hsocial. Official builds embed it from
// desktop/google-client.json, which stays out of the repository so that a fork
// does not sign people in under this project's name.
import { readFileSync } from 'node:fs'

function fromFile() {
  try { return JSON.parse(readFileSync(new URL('../google-client.json', import.meta.url), 'utf8')) } catch { return null }
}

export const GOOGLE_CLIENT = typeof __HSOCIAL_GOOGLE_CLIENT__ !== 'undefined' ? __HSOCIAL_GOOGLE_CLIENT__ : fromFile()
