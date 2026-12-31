# SETAL Cinema

A streaming web app for movies, shows and sports, built to work on
phones, computers and TVs.

## Features

- Up to five profiles per account, including a Kids profile
- My List and downloads
- Sports section

## Tech

Plain JavaScript front end on Cloudflare Workers with a D1 database.
Requires Node.js 22 or newer.

## Configuration

API keys and other settings are stored as secrets in the hosting
dashboard. Never commit them to this repository.

> Do not run the legacy unpack workflow. It can overwrite the current code.
