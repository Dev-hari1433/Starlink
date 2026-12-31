use crate::{CoreError, TransferError};

/// The one authoritative state of a transfer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransferState {
    Idle,
    /// Waiting for a peer, or for people to compare verification codes.
    Pairing,
    Connecting,
    Ready,
    Offering,
    Transferring,
    Paused,
    Reconnecting,
    Verifying,
    Completed,
    Cancelled,
    Failed(TransferError),
}

impl TransferState {
    /// No work is happening and none will start by itself.
    pub fn is_terminal(&self) -> bool {
        matches!(self, Self::Completed | Self::Cancelled | Self::Failed(_))
    }

    /// The complete transition table.
    pub fn can_become(&self, next: &Self) -> bool {
        use TransferState as S;
        match (self, next) {
            (S::Completed | S::Cancelled, _) => false,
            (S::Failed(error), S::Reconnecting) => error.is_retryable(),
            (S::Failed(_), S::Cancelled) => true,
            (S::Failed(_), _) => false,
            (_, S::Cancelled | S::Failed(_)) => true,
            (S::Idle, S::Pairing | S::Connecting) => true,
            (S::Pairing, S::Connecting | S::Ready | S::Reconnecting) => true,
            (S::Connecting, S::Pairing | S::Ready | S::Reconnecting) => true,
            (S::Ready, S::Offering | S::Reconnecting) => true,
            (S::Offering, S::Transferring | S::Reconnecting) => true,
            (S::Transferring, S::Paused | S::Reconnecting | S::Verifying) => true,
            (S::Paused, S::Transferring | S::Reconnecting | S::Verifying) => true,
            (S::Reconnecting, S::Pairing | S::Ready | S::Transferring | S::Paused) => true,
            (S::Verifying, S::Completed | S::Reconnecting) => true,
            _ => false,
        }
    }
}

/// Holds the current state and refuses illegal transitions.
#[derive(Debug)]
pub(crate) struct TransferFsm {
    state: TransferState,
}

impl TransferFsm {
    pub fn new() -> Self {
        Self {
            state: TransferState::Idle,
        }
    }

    pub fn state(&self) -> &TransferState {
        &self.state
    }

    /// Returns `false` when already in `next`.
    pub fn advance(&mut self, next: TransferState) -> Result<bool, CoreError> {
        if self.state == next {
            return Ok(false);
        }
        if !self.state.can_become(&next) {
            return Err(CoreError::IllegalTransition {
                from: self.state.clone(),
                to: next,
            });
        }
        self.state = next;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use TransferState as S;

    #[test]
    fn happy_path_and_detours() -> Result<(), CoreError> {
        let mut fsm = TransferFsm::new();
        for next in [
            S::Pairing,
            S::Connecting,
            S::Ready,
            S::Offering,
            S::Transferring,
            S::Paused,
            S::Transferring,
            S::Reconnecting,
            S::Transferring,
            S::Verifying,
            S::Completed,
        ] {
            assert!(fsm.advance(next)?);
        }
        assert_eq!(fsm.state(), &S::Completed);
        assert!(fsm.advance(S::Cancelled).is_err());
        Ok(())
    }

    #[test]
    fn contradictions_are_impossible() {
        let lost = S::Failed(TransferError::ConnectionLost("x".into()));
        let mismatch = S::Failed(TransferError::VerificationFailed);
        for (from, to) in [
            (S::Idle, S::Transferring),
            (S::Transferring, S::Completed),
            (S::Paused, S::Completed),
            (S::Cancelled, S::Transferring),
            (S::Completed, S::Paused),
            (S::Verifying, S::Paused),
            (S::Offering, S::Paused),
            (lost.clone(), S::Transferring),
            (mismatch, S::Reconnecting),
        ] {
            assert!(!from.can_become(&to), "{from:?} -> {to:?}");
        }
        assert!(lost.can_become(&S::Reconnecting));
        assert!(lost.can_become(&S::Cancelled));
    }
}
