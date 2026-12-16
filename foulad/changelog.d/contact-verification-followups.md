business profile: contact verification follow-ups

- A sent SMS or email is never refunded when a later write fails; the profile read skips the contact-verification lookup entirely while both flags are off; clearing verified state on a contact change now runs before the contact write and fails the change visibly instead of being swallowed. No contract change, no migration.
