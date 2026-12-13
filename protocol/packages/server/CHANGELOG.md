# @kaspa-x402/server

## 1.0.3

### Patch Changes

- Updated dependencies [080d653]
  - @kaspa-x402/core@1.0.3
  - @kaspa-x402/covenant@1.0.3

## 1.0.2

### Patch Changes

- 70b7966: Post-1.0.1 exact payment recovery and chain-evidence fixes:

  - Preserve full uint64 input sequences in PNN submission and readback, retry selected-chain evidence, and recover standard-native payments from removed receipt checkpoints (#42).
  - Recover claimed exact payments after authorization expiry (#43).
  - Check claimed exact payments before verification can offer a replacement (#44).
  - Keep paid exact replay available during PNN read failures (#45).
  - Reject reported covenant bindings on exact payment outputs across UTXO and full transaction readback checks (#47).
- @kaspa-x402/core@1.0.2
  - @kaspa-x402/covenant@1.0.2
