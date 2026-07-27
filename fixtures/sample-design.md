# Design Fixture

## Functional Requirements

- User can log in with valid credentials.
- Invalid password displays a clear error.
- The account locks after repeated failures.

## Design Gap

- Password expiration policy is not defined.
- Lockout duration is not defined.

## Table

| Field | Type |
| email | string |
| password | string |
