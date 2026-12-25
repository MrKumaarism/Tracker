/* ═══════════════════════════════════════════════════════
   Reading and writing one list of rows in Firestore, for Fuel and Inventory.

     users/{uid}/{name}/{id}                 the rows
     users/{uid}/{name}/_deleted/ids/{id}    deletion markers: { deletedAt }

   The markers sit below the list, so the existing security rules cover them
   and older versions of the app, which read only the list, never see them.
   ═══════════════════════════════════════════════════════ */

import { collection, doc, onSnapshot, writeBatch, setDoc, deleteDoc, getDocsFromServer } from "./vendor/firebase-firestore.js";

const isFromServer = (snapshot) => !snapshot.metadata.fromCache;

export function cloudList(db, name, getUid) {
    const rowRef = (id) => doc(db, 'users', getUid(), name, id);
    const markersRef = () => collection(db, 'users', getUid(), name, '_deleted', 'ids');

    return {
        write(row, { revive }) {
            if (!revive) return setDoc(rowRef(row.id), row);
            return writeBatch(db).set(rowRef(row.id), row).delete(doc(markersRef(), row.id)).commit();
        },

        /** The row goes and its marker appears together, or neither does. */
        remove(id, deletedAt) {
            if (!deletedAt) return deleteDoc(rowRef(id));
            return writeBatch(db).delete(rowRef(id)).set(doc(markersRef(), id), { deletedAt }).commit();
        },

        /** Returns a function that stops listening. */
        listen(sync) {
            const options = { includeMetadataChanges: true };
            const stopRows = onSnapshot(collection(db, 'users', getUid(), name), options, (snapshot) => {
                const docs = snapshot.docs.map(d => ({ row: { ...d.data(), id: d.id }, unsent: d.metadata.hasPendingWrites }));
                sync.snapshot(docs, { confirmed: isFromServer(snapshot) });
            }, (err) => {
                console.error(`Could not listen to ${name}:`, err);
                sync.listenFailed(err);
            });
            const stopMarkers = onSnapshot(markersRef(), options, (snapshot) => {
                sync.markers(snapshot.docs.map(d => ({ id: d.id, deletedAt: d.data().deletedAt })), { confirmed: isFromServer(snapshot) });
            }, (err) => {
                console.error(`Could not listen to deleted ${name}:`, err);
                sync.markersUnavailable();
            });
            return () => { stopRows(); stopMarkers(); };
        },

        async fetch() {
            const snapshot = await getDocsFromServer(collection(db, 'users', getUid(), name));
            return snapshot.docs.map(d => ({ ...d.data(), id: d.id }));
        },
    };
}
