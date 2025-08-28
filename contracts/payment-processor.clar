;; PaymentProcessor.clar
;; Core contract for processing payments in the Decentralized EV Charging Grid.
;; Handles automated payments based on real-time kWh consumption, integrates with price oracles,
;; supports partial payments for long sessions, and ensures secure token transfers.
;; Assumes integration with EnergyToken (SIP-010 fungible token) and PriceOracle contracts.

;; Traits
(use-trait ft-trait .sip-010-trait.sip-010-trait)
(use-trait oracle-trait .price-oracle-trait.price-oracle-trait) ;; Assume a trait for price oracle

;; Constants
(define-constant ERR-UNAUTHORIZED (err u100))
(define-constant ERR-INVALID-SESSION (err u101))
(define-constant ERR-INSUFFICIENT-BALANCE (err u102))
(define-constant ERR-INVALID-AMOUNT (err u103))
(define-constant ERR-SESSION-ACTIVE (err u104))
(define-constant ERR-SESSION-ENDED (err u105))
(define-constant ERR-INVALID-PRICE (err u106))
(define-constant ERR-ORACLE-FAIL (err u107))
(define-constant ERR-PAUSED (err u108))
(define-constant ERR-INVALID-PARAMS (err u109))
(define-constant ERR-DISPUTE-EXISTS (err u110))
(define-constant ERR-NO-DISPUTE (err u111))
(define-constant ERR-DISPUTE-RESOLVED (err u112))
(define-constant MAX-PARTIAL-PAYMENTS u10) ;; Max partial payments per session
(define-constant DISPUTE_WINDOW u144) ;; 144 blocks ~1 day

;; Data Variables
(define-data-var contract-owner principal tx-sender)
(define-data-var paused bool false)
(define-data-var token-contract principal 'SP000000000000000000002Q6VF78.energy-token) ;; Placeholder
(define-data-var oracle-contract principal 'SP000000000000000000002Q6VF78.price-oracle) ;; Placeholder
(define-data-var total-processed uint u0)
(define-data-var fee-percentage uint u100) ;; 1% fee, in basis points

;; Data Maps
(define-map charging-sessions
  { session-id: uint }
  {
    user: principal,
    station-owner: principal,
    start-block: uint,
    end-block: (optional uint),
    consumed-kwh: uint,
    paid-amount: uint,
    partial-payments: (list 10 uint), ;; List of partial payment amounts
    price-per-kwh: uint, ;; At start, or dynamic
    active: bool,
    disputed: bool
  }
)

(define-map session-disputes
  { session-id: uint }
  {
    disputant: principal,
    reason: (string-utf8 256),
    claimed-kwh: uint,
    resolved: bool,
    resolution-amount: (optional uint),
    resolution-block: (optional uint)
  }
)

(define-map user-session-count
  { user: principal }
  uint
)

;; Private Functions
(define-private (is-owner)
  (is-eq tx-sender (var-get contract-owner))
)

(define-private (transfer-tokens (amount uint) (from principal) (to principal) (memo (optional (buff 34))))
  (contract-call? .energy-token transfer amount from to memo) ;; Assuming SIP-010
)

(define-private (get-current-price (region (string-ascii 32)))
  (contract-call? .price-oracle get-price region) ;; Returns (ok uint)
)

(define-private (calculate-cost (kwh uint) (price uint))
  (mul kwh price)
)

(define-private (apply-fee (amount uint))
  (let ((fee (div (mul amount (var-get fee-percentage)) u10000)))
    {net: (- amount fee), fee: fee}
  )
)

;; Public Functions

;; Admin: Set paused state
(define-public (set-paused (new-paused bool))
  (begin
    (asserts! (is-owner) ERR-UNAUTHORIZED)
    (ok (var-set paused new-paused))
  )
)

;; Admin: Update fee percentage
(define-public (set-fee-percentage (new-fee uint))
  (begin
    (asserts! (is-owner) ERR-UNAUTHORIZED)
    (asserts! (<= new-fee u500) ERR-INVALID-PARAMS) ;; Max 5%
    (ok (var-set fee-percentage new-fee))
  )
)

;; Admin: Update token contract
(define-public (set-token-contract (new-token principal))
  (begin
    (asserts! (is-owner) ERR-UNAUTHORIZED)
    (ok (var-set token-contract new-token))
  )
)

;; Admin: Update oracle contract
(define-public (set-oracle-contract (new-oracle principal))
  (begin
    (asserts! (is-owner) ERR-UNAUTHORIZED)
    (ok (var-set oracle-contract new-oracle))
  )
)

;; Start a charging session
(define-public (start-session (station-owner principal) (region (string-ascii 32)) (estimated-kwh uint))
  (let
    (
      (price-response (get-current-price region))
      (price (unwrap! price-response ERR-ORACLE-FAIL))
      (session-id (+ (map-get? user-session-count {user: tx-sender}) u1))
      (initial-cost (calculate-cost estimated-kwh price))
    )
    (asserts! (not (var-get paused)) ERR-PAUSED)
    (asserts! (> estimated-kwh u0) ERR-INVALID-AMOUNT)
    (asserts! (> price u0) ERR-INVALID-PRICE)
    ;; Pre-authorize or check balance - assuming user has approved transfer
    (try! (transfer-tokens initial-cost tx-sender (as-contract tx-sender) (some 0x7374617274))) ;; Escrow
    (map-set charging-sessions
      {session-id: session-id}
      {
        user: tx-sender,
        station-owner: station-owner,
        start-block: block-height,
        end-block: none,
        consumed-kwh: u0,
        paid-amount: u0,
        partial-payments: (list),
        price-per-kwh: price,
        active: true,
        disputed: false
      }
    )
    (map-set user-session-count {user: tx-sender} session-id)
    (print {event: "session-started", session-id: session-id, estimated-kwh: estimated-kwh})
    (ok session-id)
  )
)

;; Update consumption (called by station or oracle)
(define-public (update-consumption (session-id uint) (additional-kwh uint))
  (let
    (
      (session (unwrap! (map-get? charging-sessions {session-id: session-id}) ERR-INVALID-SESSION))
      (user (get user session))
      (current-kwh (get consumed-kwh session))
      (price (get price-per-kwh session))
      (additional-cost (calculate-cost additional-kwh price))
      (fees (apply-fee additional-cost))
    )
    (asserts! (not (var-get paused)) ERR-PAUSED)
    (asserts! (get active session) ERR-SESSION-ENDED)
    (asserts! (or (is-eq tx-sender (get station-owner session)) (is-eq tx-sender user)) ERR-UNAUTHORIZED)
    (asserts! (> additional-kwh u0) ERR-INVALID-AMOUNT)
    (asserts! (< (len (get partial-payments session)) MAX-PARTIAL-PAYMENTS) ERR-INVALID-PARAMS)
    ;; Transfer additional cost to escrow if needed, but for simplicity, assume pre-paid or post-pay
    (map-set charging-sessions {session-id: session-id}
      (merge session {
        consumed-kwh: (+ current-kwh additional-kwh),
        partial-payments: (append (get partial-payments session) additional-cost)
      })
    )
    (print {event: "consumption-updated", session-id: session-id, additional-kwh: additional-kwh})
    (ok additional-cost)
  )
)

;; End session and finalize payment
(define-public (end-session (session-id uint))
  (let
    (
      (session (unwrap! (map-get? charging-sessions {session-id: session-id}) ERR-INVALID-SESSION))
      (user (get user session))
      (owner (get station-owner session))
      (total-kwh (get consumed-kwh session))
      (total-cost (fold + (get partial-payments session) u0))
      (fees (apply-fee total-cost))
      (net-to-owner (get net fees))
    )
    (asserts! (not (var-get paused)) ERR-PAUSED)
    (asserts! (get active session) ERR-SESSION-ENDED)
    (asserts! (or (is-eq tx-sender user) (is-eq tx-sender owner)) ERR-UNAUTHORIZED)
    ;; Transfer net to owner, fee to contract owner, refund excess if pre-paid
    (try! (as-contract (transfer-tokens net-to-owner tx-sender owner (some 0x656e64))))
    (try! (as-contract (transfer-tokens (get fee fees) tx-sender (var-get contract-owner) (some 0x666565))))
    ;; Refund if overpaid, but for now assume exact
    (map-set charging-sessions {session-id: session-id}
      (merge session {
        end-block: (some block-height),
        paid-amount: total-cost,
        active: false
      })
    )
    (var-set total-processed (+ (var-get total-processed) total-cost))
    (print {event: "session-ended", session-id: session-id, total-kwh: total-kwh, total-cost: total-cost})
    (ok total-cost)
  )
)

;; Dispute a session
(define-public (dispute-session (session-id uint) (reason (string-utf8 256)) (claimed-kwh uint))
  (let
    (
      (session (unwrap! (map-get? charging-sessions {session-id: session-id}) ERR-INVALID-SESSION))
      (end-block (unwrap! (get end-block session) ERR-SESSION-ACTIVE))
    )
    (asserts! (not (var-get paused)) ERR-PAUSED)
    (asserts! (not (get disputed session)) ERR-DISPUTE-EXISTS)
    (asserts! (< (- block-height end-block) DISPUTE_WINDOW) ERR-INVALID-PARAMS)
    (asserts! (is-eq tx-sender (get user session)) ERR-UNAUTHORIZED)
    (asserts! (< claimed-kwh (get consumed-kwh session)) ERR-INVALID-AMOUNT)
    (map-set session-disputes {session-id: session-id}
      {
        disputant: tx-sender,
        reason: reason,
        claimed-kwh: claimed-kwh,
        resolved: false,
        resolution-amount: none,
        resolution-block: none
      }
    )
    (map-set charging-sessions {session-id: session-id}
      (merge session {disputed: true})
    )
    (print {event: "session-disputed", session-id: session-id})
    (ok true)
  )
)

;; Resolve dispute (admin or governance)
(define-public (resolve-dispute (session-id uint) (resolution-amount uint))
  (let
    (
      (dispute (unwrap! (map-get? session-disputes {session-id: session-id}) ERR-NO-DISPUTE))
      (session (unwrap! (map-get? charging-sessions {session-id: session-id}) ERR-INVALID-SESSION))
      (original-paid (get paid-amount session))
      (user (get user session))
      (owner (get station-owner session))
    )
    (asserts! (is-owner) ERR-UNAUTHORIZED) ;; For now, admin only
    (asserts! (not (get resolved dispute)) ERR-DISPUTE-RESOLVED)
    (asserts! (< resolution-amount original-paid) ERR-INVALID-AMOUNT)
    (let ((refund (- original-paid resolution-amount)))
      (try! (transfer-tokens refund owner user (some 0x726566756e64))) ;; Refund from owner to user
    )
    (map-set session-disputes {session-id: session-id}
      (merge dispute {
        resolved: true,
        resolution-amount: (some resolution-amount),
        resolution-block: (some block-height)
      })
    )
    (map-set charging-sessions {session-id: session-id}
      (merge session {
        paid-amount: resolution-amount,
        disputed: false
      })
    )
    (print {event: "dispute-resolved", session-id: session-id, resolution-amount: resolution-amount})
    (ok true)
  )
)

;; Read-only Functions

(define-read-only (get-session-details (session-id uint))
  (map-get? charging-sessions {session-id: session-id})
)

(define-read-only (get-dispute-details (session-id uint))
  (map-get? session-disputes {session-id: session-id})
)

(define-read-only (get-total-processed)
  (ok (var-get total-processed))
)

(define-read-only (get-fee-percentage)
  (ok (var-get fee-percentage))
)

(define-read-only (is-paused)
  (ok (var-get paused))
)

(define-read-only (get-session-count (user principal))
  (default-to u0 (map-get? user-session-count {user: user}))
)