// @ts-check

import { Command, Final, Success, Undo, effectPipe, runEffect } from 'pure-effect';

/**
 * A recovery job for a flow with undos
 *
 * A run that a bug rejected or a crash stopped undoes nothing more, and a run whose undo failed leaves something in
 * place. The job finds those bookings and runs the same undo steps the flow does. Copy the whole file and rename: each
 * part is there for a case that costs money, and the failures guide says which.
 *
 * Importing this file does nothing. Call `makeBookings` with your services, call `book` for each booking, and run
 * `recoverBookings` on a schedule. Give every call a timeout, so no run outlasts `leaseMs`: a hung charge could
 * otherwise go through after the job has refunded it.
 */

/**
 * @typedef {Object} Booking
 * @property {string} id - Chosen before the run, since every undo goes by it.
 * @property {string} flight
 * @property {number} total
 */

/**
 * Where a booking's status is kept. Only `book` and `recoverBookings` write the status, never a step of the flow, so
 * no undo can delete it. `save` is the flow's point of no return.
 * @typedef {Object} TripStore
 * @property {(id: string) => Promise<unknown>} start - Marks the booking started, with the time.
 * @property {(id: string, status: 'booked' | 'undone') => Promise<unknown>} finish
 * @property {(before: number) => Promise<string[]>} findStarted - The bookings still started since `before` or earlier.
 * @property {(id: string) => Promise<unknown>} save
 * @property {(id: string) => Promise<unknown>} unsave
 * @property {(id: string) => Promise<boolean>} isSaved
 */

/**
 * The services the flow and the job call. Each undo (`release`, `refund`, `unsave`) must do nothing, and succeed, when
 * there is nothing to undo, and must be safe to run twice.
 * @typedef {Object} BookingServices
 * @property {{ hold(id: string, flight: string): Promise<unknown>, release(id: string): Promise<unknown> }} airline
 * @property {{ charge(id: string, total: number): Promise<unknown>, refund(id: string): Promise<unknown> }} payments
 * @property {TripStore} trips
 * @property {{ send(id: string): Promise<{ messageId: string }> }} mailer
 * @property {{ alert(message: string): Promise<unknown> }} pager
 * @property {number | undefined} [leaseMs] - Longer than any run can take. Defaults to ten minutes.
 */

/**
 * @param {BookingServices} services
 */
export function makeBookings({ airline, payments, trips, mailer, pager, leaseMs = 10 * 60 * 1000 }) {
    const releaseSeat = (/** @type {string} */ bookingId) => {
        const cmdReleaseSeat = () => airline.release(bookingId);
        return Command(cmdReleaseSeat, () => Success(bookingId));
    };
    const refundCard = (/** @type {string} */ bookingId) => {
        const cmdRefundCard = () => payments.refund(bookingId);
        return Command(cmdRefundCard, () => Success(bookingId));
    };
    // A save that timed out may have gone through, so the undo clears it, or the booking would read as booked.
    const unsaveBooking = (/** @type {string} */ bookingId) => {
        const cmdUnsaveBooking = () => trips.unsave(bookingId);
        return Command(cmdUnsaveBooking, () => Success(bookingId));
    };
    // The undo steps, latest first, written once: the flow's unit and the recovery job both run them. A pipeline stops
    // at its first Failure, so a failed refund keeps the seat held until the job's next pass.
    const undoBooking = (/** @type {string} */ bookingId) =>
        effectPipe(unsaveBooking, refundCard, releaseSeat)(bookingId);

    const holdSeat = (/** @type {Booking} */ booking) => {
        const cmdHoldSeat = () => airline.hold(booking.id, booking.flight);
        return Command(cmdHoldSeat, () => Success(booking));
    };
    const chargeCard = (/** @type {Booking} */ booking) => {
        const cmdChargeCard = () => payments.charge(booking.id, booking.total);
        return Command(cmdChargeCard, () => Success(booking));
    };
    // The point of no return. The store records the booking as saved, which the job reads.
    const saveBooking = (/** @type {Booking} */ booking) => {
        const cmdSaveBooking = () => trips.save(booking.id);
        return Command(cmdSaveBooking, () => Success(booking));
    };
    // One unit with the job's undo, made final once saved, so nothing after it can undo the trip.
    const reserve = (/** @type {Booking} */ booking) =>
        Final(Undo(effectPipe(holdSeat, chargeCard, saveBooking)(booking), () => undoBooking(booking.id)));
    // After the point of no return: a mail server that is down fails the run, and the trip stays booked.
    const sendItinerary = (/** @type {Booking} */ booking) => {
        const cmdSendItinerary = () => mailer.send(booking.id);
        return Command(cmdSendItinerary, (sent) => Success({ bookingId: booking.id, messageId: sent.messageId }));
    };
    const bookTrip = (/** @type {Booking} */ booking) => effectPipe(reserve, sendItinerary)(booking);

    /**
     * Books a trip. It marks the booking started before the run, and finished only once nothing is left to undo. A run
     * that rejects, or one in which an undo failed, leaves it started for the job, and a failed undo pages a person.
     * @param {Booking} booking
     */
    const book = async (booking) => {
        await trips.start(booking.id);
        let undoFailed = false;
        const result = await runEffect(
            bookTrip(booking),
            { bookingId: booking.id },
            {
                // If a hook installed at startup already pages, keep only the flag here, so one failure pages once.
                onUndoFailed: async (failure) => {
                    undoFailed = true;
                    await pager.alert(`Undo ${failure.name} failed for booking ${booking.id}.`);
                }
            }
        );
        if (undoFailed) return result;
        // As the job decides: a run that got past its point of no return is booked, even if a later step failed.
        const booked = result.type === 'Success' || (await trips.isSaved(booking.id));
        await trips.finish(booking.id, booked ? 'booked' : 'undone');
        return result;
    };

    /**
     * Finishes the bookings a run left started. Run it on a schedule. It takes only those started more than a lease
     * ago, so never one still running. A saved booking is finished as booked, never undone. An undo it cannot finish
     * pages a person and leaves the booking started for the next pass.
     * @param {number} [now] - A parameter so a test can move the clock.
     */
    const recoverBookings = async (now = Date.now()) => {
        for (const bookingId of await trips.findStarted(now - leaseMs)) {
            if (await trips.isSaved(bookingId)) {
                await trips.finish(bookingId, 'booked');
                continue;
            }
            const result = await runEffect(undoBooking(bookingId), { bookingId });
            if (result.type === 'Success') await trips.finish(bookingId, 'undone');
            else await pager.alert(`Recovery could not undo booking ${bookingId}; the next pass tries again.`);
        }
    };

    return { book, recoverBookings };
}
