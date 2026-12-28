--------------------------- MODULE Delivery ---------------------------
EXTENDS Naturals, FiniteSets
CONSTANT Fault
Events == {1, 2, 3}
Readers == {1, 2}
VARIABLES accepted, pending, copies, reading, receipts, raw
vars == <<accepted, pending, copies, reading, receipts, raw>>
Stored == {e \in Events : copies[e] > 0}
Init ==
    /\ accepted = {}
    /\ pending = {}
    /\ copies = [e \in Events |-> 0]
    /\ reading = [r \in Readers |-> {}]
    /\ receipts = {}
    /\ raw = {}
Publish(e) ==
    /\ e \notin accepted
    /\ accepted' = accepted \cup {e}
    /\ pending' = pending \cup {e}
    /\ UNCHANGED <<copies, reading, receipts, raw>>
Read(r,b) ==
    /\ reading[r] = {}
    /\ b # {} /\ Cardinality(b) <= 2
    /\ reading' = [reading EXCEPT ![r] = b]
    /\ pending' = IF Fault = "pop" THEN pending \ b ELSE pending
    /\ UNCHANGED <<accepted, copies, receipts, raw>>
Commit(r) ==
    /\ reading[r] # {}
    /\ copies' = [e \in Events |-> IF e \in reading[r]
        THEN (IF Fault = "duplicate" \/ (Fault = "pruned" /\ e \notin raw)
              THEN copies[e]+1 ELSE 1) ELSE copies[e]]
    /\ raw' = raw \cup (reading[r] \ Stored)
    /\ receipts' = receipts \cup {reading[r]}
    /\ reading' = [reading EXCEPT ![r] = {}]
    /\ UNCHANGED <<accepted, pending>>
Interrupt(r) ==
    /\ reading[r] # {}
    /\ reading' = [reading EXCEPT ![r] = {}]
    /\ receipts' = IF Fault = "early" THEN receipts \cup {reading[r]} ELSE receipts
    /\ UNCHANGED <<accepted, pending, copies, raw>>
Ack(b) ==
    /\ pending' = IF Fault = "stale" THEN {} ELSE pending \ b
    /\ UNCHANGED <<accepted, copies, reading, receipts, raw>>
Restart ==
    /\ pending' = IF Fault = "volatile" THEN {} ELSE pending
    /\ reading' = [r \in Readers |-> {}]
    /\ receipts' = {}
    /\ UNCHANGED <<accepted, copies, raw>>
Prune(e) ==
    /\ raw' = raw \ {e}
    /\ UNCHANGED <<accepted, pending, copies, reading, receipts>>
Next ==
    \/ \E e \in Events : Publish(e)
    \/ \E r \in Readers : (\E b \in SUBSET pending : Read(r,b)) \/ Commit(r) \/ Interrupt(r)
    \/ \E b \in receipts : Ack(b)
    \/ Restart
    \/ \E e \in raw : Prune(e)
Spec == Init /\ [][Next]_vars
Recoverable == accepted = pending \cup Stored
Unique == \A e \in Events : copies[e] <= 1
=======================================================================
