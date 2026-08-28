"""Conversational agent layer for Carve.

A thin, additive surface that lets Gemini Flash drive the existing Carve job
handlers from natural language. Nothing here mutates the core pipeline — the
agent only *calls* `runner.submit(...)` with the same params the REST routes
already accept, so every existing flow keeps working untouched.
"""
