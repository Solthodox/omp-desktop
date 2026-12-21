# AccessVault Specification

Fee changes (`setFee`) must be executed through the timelocked owner contract
(`timelock`), never directly by an `ADMIN_ROLE` holder. Any direct admin-only fee
setter violates the timelock requirement. The role admin may manage non-fee
operational parameters only after the timelock delay has elapsed.
