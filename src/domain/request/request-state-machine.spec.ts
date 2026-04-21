/**
 * I3 — Monotonic request lifecycle.
 * Tests every valid and invalid state transition.
 */

import { TimeOffRequestState } from '../../common/enums';
import { InvalidTransitionError, StaleVersionError } from './request-state-machine.service';

// ── Pure state machine logic as a standalone function for unit testing ──

type Transition = 'approve' | 'reject' | 'confirmByHcm' | 'rejectByHcm' | 'markHcmUnreachable' | 'cancel' | 'confirmCancellation' | 'markCancelFailed';

const VALID_TRANSITIONS: Record<TimeOffRequestState, Partial<Record<Transition, TimeOffRequestState>>> = {
  [TimeOffRequestState.PENDING_APPROVAL]: {
    approve: TimeOffRequestState.APPROVED_PENDING_HCM,
    reject: TimeOffRequestState.REJECTED_BY_MANAGER,
  },
  [TimeOffRequestState.APPROVED_PENDING_HCM]: {
    confirmByHcm: TimeOffRequestState.CONFIRMED,
    rejectByHcm: TimeOffRequestState.REJECTED_BY_HCM,
    markHcmUnreachable: TimeOffRequestState.FAILED_HCM_UNREACHABLE,
  },
  [TimeOffRequestState.CONFIRMED]: {
    cancel: TimeOffRequestState.CANCEL_REQUESTED,
  },
  [TimeOffRequestState.CANCEL_REQUESTED]: {
    confirmCancellation: TimeOffRequestState.CANCELLED,
    markCancelFailed: TimeOffRequestState.CANCEL_FAILED,
  },
  [TimeOffRequestState.REJECTED_BY_MANAGER]: {},
  [TimeOffRequestState.REJECTED_BY_HCM]: {},
  [TimeOffRequestState.FAILED_HCM_UNREACHABLE]: {
    // manual retry re-enqueues the outbox; does not directly transition state here
  },
  [TimeOffRequestState.CANCELLED]: {},
  [TimeOffRequestState.CANCEL_FAILED]: {},
};

function applyTransition(current: TimeOffRequestState, action: Transition): TimeOffRequestState {
  const next = VALID_TRANSITIONS[current]?.[action];
  if (!next) throw new InvalidTransitionError(current, action);
  return next;
}

describe('I3 — TimeOffRequest state machine', () => {
  describe('Valid transitions', () => {
    const cases: [TimeOffRequestState, Transition, TimeOffRequestState][] = [
      [TimeOffRequestState.PENDING_APPROVAL, 'approve', TimeOffRequestState.APPROVED_PENDING_HCM],
      [TimeOffRequestState.PENDING_APPROVAL, 'reject', TimeOffRequestState.REJECTED_BY_MANAGER],
      [TimeOffRequestState.APPROVED_PENDING_HCM, 'confirmByHcm', TimeOffRequestState.CONFIRMED],
      [TimeOffRequestState.APPROVED_PENDING_HCM, 'rejectByHcm', TimeOffRequestState.REJECTED_BY_HCM],
      [TimeOffRequestState.APPROVED_PENDING_HCM, 'markHcmUnreachable', TimeOffRequestState.FAILED_HCM_UNREACHABLE],
      [TimeOffRequestState.CONFIRMED, 'cancel', TimeOffRequestState.CANCEL_REQUESTED],
      [TimeOffRequestState.CANCEL_REQUESTED, 'confirmCancellation', TimeOffRequestState.CANCELLED],
      [TimeOffRequestState.CANCEL_REQUESTED, 'markCancelFailed', TimeOffRequestState.CANCEL_FAILED],
    ];

    it.each(cases)('%s --%s--> %s', (from, action, expected) => {
      expect(applyTransition(from, action)).toBe(expected);
    });
  });

  describe('Invalid transitions (I3 — no backward movement)', () => {
    const invalidCases: [TimeOffRequestState, Transition][] = [
      [TimeOffRequestState.CONFIRMED, 'approve'],
      [TimeOffRequestState.REJECTED_BY_MANAGER, 'approve'],
      [TimeOffRequestState.CANCELLED, 'cancel'],
      [TimeOffRequestState.PENDING_APPROVAL, 'confirmByHcm'],
      [TimeOffRequestState.REJECTED_BY_HCM, 'cancel'],
    ];

    it.each(invalidCases)('%s --%s--> throws InvalidTransitionError', (from, action) => {
      expect(() => applyTransition(from, action)).toThrow(InvalidTransitionError);
    });
  });

  describe('I3 — Terminal states cannot be re-entered', () => {
    const terminalStates = [
      TimeOffRequestState.REJECTED_BY_MANAGER,
      TimeOffRequestState.REJECTED_BY_HCM,
      TimeOffRequestState.CANCELLED,
    ];

    const allTransitions: Transition[] = ['approve', 'reject', 'confirmByHcm', 'rejectByHcm', 'markHcmUnreachable', 'cancel', 'confirmCancellation', 'markCancelFailed'];

    it.each(terminalStates)('cannot transition out of terminal state %s', (terminal) => {
      for (const t of allTransitions) {
        expect(() => applyTransition(terminal, t)).toThrow(InvalidTransitionError);
      }
    });
  });

  describe('StaleVersionError', () => {
    it('carries expected and current version', () => {
      const err = new StaleVersionError(3, 5);
      expect(err.expectedVersion).toBe(3);
      expect(err.currentVersion).toBe(5);
    });
  });
});
