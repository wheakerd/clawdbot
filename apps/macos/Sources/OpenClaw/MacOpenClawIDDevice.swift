import Foundation
import OpenClawKit

/// This Mac as an OpenClaw ID device of one claw. Preferences select it; D, W and W_node live in
/// their own Keychain items and the pin and restart inputs in the native trust store.
struct MacOpenClawIDDevice: Equatable {
    enum Approval: String { case device, recoveryKit, invite, recoveryV2 }

    let hostname: String
    let clawID: String
    let discoveryOrigin: URL
    /// Selects D, W and the device's trust row.
    var deviceEnrollmentID: UUID
    /// Selects W_node and its trust row while this Mac runs tools for the claw.
    var nodeEnrollmentID: UUID?
    let approvedWith: Approval
    /// The invite's role when this Mac joined as a member; nil for an owner device. Members have
    /// no node and none of the owner's device actions.
    var memberRole: String?
    /// The OpenClaw ID account a member device joined for. Only its Discovery session can tell that
    /// the claw no longer lists this member; another account's session is asked to sign in again.
    var memberAccountID: String?

    func sameOperator(as other: Self) -> Bool {
        var candidate = other
        candidate.nodeEnrollmentID = self.nodeEnrollmentID
        return candidate == self
    }

    var admission: OpenClawIDAdmission {
        self.memberRole == nil ? .owner : .member
    }
}

/// A member join waiting for an owner's approval. D and W are already in the Keychain under
/// `deviceEnrollmentID`; the redemption is with the claw's Gateway.
struct MacOpenClawIDPendingJoin: Equatable {
    let hostname: String
    let clawID: String
    let rootFingerprint: String
    let discoveryOrigin: URL
    let deviceEnrollmentID: UUID
    /// The OpenClaw ID account the request was sent for; another account's sign-in does not resume it.
    let accountID: String
    let requestedAt: Date
    var comparisonCode: String?

    /// A redemption no owner decided on expires at the Gateway after seven days.
    func expired(now: Date = Date()) -> Bool {
        now.timeIntervalSince(self.requestedAt) >= 7 * 86400
    }
}

/// Owns which claw this Mac is an owner or member device of, its Discovery session and the Keychain keys.
/// The node worker only ever receives W_node through the node coordinator's selection.
@MainActor
final class MacOpenClawIDDeviceStore {
    static let shared = MacOpenClawIDDeviceStore(
        defaults: AppDefaults.standard,
        databaseURL: MacNodeOpenClawIDSelectionStore.shared.databaseURL)

    private var localRemoval: UUID?
    private let defaults: UserDefaults
    private let removalKey = "openclaw.mac.openClawID.lastRemoval"
    private let pendingKey = "openclaw.mac.openClawID.pendingJoin"
    private let key = "openclaw.mac.openClawID.device"
    let databaseURL: URL

    init(defaults: UserDefaults, databaseURL: URL) {
        self.defaults = defaults
        self.databaseURL = databaseURL
    }

    private let pendingRecoveryKey = "openclaw.mac.openClawID.pendingRecovery"

    func load() -> MacOpenClawIDDevice? {
        self.readDevice(self.key)
    }

    func pendingRecovery() -> MacOpenClawIDDevice? {
        guard let pending = self.readDevice(self.pendingRecoveryKey), pending.approvedWith == .recoveryV2,
              pending.deviceEnrollmentID != self.load()?.deviceEnrollmentID else { return nil }
        return pending
    }

    func stageRecovery(_ device: MacOpenClawIDDevice, replacing previousID: UUID? = nil) throws {
        try Task.checkCancellation()
        let pending = self.pendingRecovery()
        guard device.approvedWith == .recoveryV2, pending?.deviceEnrollmentID == previousID,
              device.deviceEnrollmentID != previousID else { throw OpenClawIDNodeEnrollmentError.notAdmitted }
        if let pending {
            guard pending.hostname == device.hostname, pending.clawID == device.clawID,
                  pending.discoveryOrigin == device.discoveryOrigin
            else { throw OpenClawIDNodeEnrollmentError.notAdmitted }
        }
        self.writeDevice(device, key: self.pendingRecoveryKey)
        if let previousID { OpenClawIDV2Credential.forget(enrollmentID: previousID) }
    }

    func clearPendingRecovery(_ id: UUID) {
        guard self.readDevice(self.pendingRecoveryKey)?.deviceEnrollmentID == id else { return }
        self.defaults.removeObject(forKey: self.pendingRecoveryKey)
        if self.load()?.deviceEnrollmentID != id { OpenClawIDV2Credential.forget(enrollmentID: id) }
    }

    private func readDevice(_ key: String) -> MacOpenClawIDDevice? {
        guard let fields = self.defaults.dictionary(forKey: key) as? [String: String],
              let hostname = fields["hostname"], let clawID = fields["clawID"],
              let origin = fields["discoveryOrigin"].flatMap(URL.init(string:)),
              let device = fields["deviceEnrollmentID"].flatMap(UUID.init(uuidString:)),
              let approval = fields["approvedWith"].flatMap(MacOpenClawIDDevice.Approval.init(rawValue:))
        else { return nil }
        return .init(
            hostname: hostname,
            clawID: clawID,
            discoveryOrigin: origin,
            deviceEnrollmentID: device,
            nodeEnrollmentID: fields["nodeEnrollmentID"].flatMap(UUID.init(uuidString:)),
            approvedWith: approval,
            memberRole: fields["memberRole"],
            memberAccountID: fields["memberAccountID"])
    }

    func requiresV2(hostname: String, clawID: String) -> Bool {
        [self.load(), self.pendingRecovery()].compactMap(\.self).contains {
            $0.approvedWith == .recoveryV2 && ($0.hostname == hostname || $0.clawID == clawID)
        }
    }

    func save(_ device: MacOpenClawIDDevice?) {
        guard let device else {
            self.defaults.removeObject(forKey: self.key)
            return
        }
        self.writeDevice(device, key: self.key)
        self.clearRemoval()
    }

    private func writeDevice(_ device: MacOpenClawIDDevice, key: String) {
        var fields = [
            "hostname": device.hostname,
            "clawID": device.clawID,
            "discoveryOrigin": device.discoveryOrigin.absoluteString,
            "deviceEnrollmentID": device.deviceEnrollmentID.uuidString,
            "approvedWith": device.approvedWith.rawValue,
        ]
        fields["nodeEnrollmentID"] = device.nodeEnrollmentID?.uuidString
        fields["memberRole"] = device.memberRole
        fields["memberAccountID"] = device.memberAccountID
        self.defaults.set(fields, forKey: key)
    }

    func pendingJoin() -> MacOpenClawIDPendingJoin? {
        guard let fields = self.defaults.dictionary(forKey: self.pendingKey),
              let hostname = fields["hostname"] as? String, let clawID = fields["clawID"] as? String,
              let root = fields["rootFingerprint"] as? String,
              let origin = (fields["discoveryOrigin"] as? String).flatMap(URL.init(string:)),
              let device = (fields["deviceEnrollmentID"] as? String).flatMap(UUID.init(uuidString:)),
              let account = fields["accountID"] as? String, let requested = fields["requestedAt"] as? Double
        else { return nil }
        return .init(
            hostname: hostname,
            clawID: clawID,
            rootFingerprint: root,
            discoveryOrigin: origin,
            deviceEnrollmentID: device,
            accountID: account,
            requestedAt: Date(timeIntervalSince1970: requested),
            comparisonCode: fields["comparisonCode"] as? String)
    }

    func savePendingJoin(_ join: MacOpenClawIDPendingJoin?) {
        guard let join else {
            self.defaults.removeObject(forKey: self.pendingKey)
            return
        }
        var fields: [String: Any] = [
            "hostname": join.hostname, "clawID": join.clawID, "rootFingerprint": join.rootFingerprint,
            "discoveryOrigin": join.discoveryOrigin.absoluteString,
            "deviceEnrollmentID": join.deviceEnrollmentID.uuidString, "accountID": join.accountID,
            "requestedAt": join.requestedAt.timeIntervalSince1970,
        ]
        fields["comparisonCode"] = join.comparisonCode
        self.defaults.set(fields, forKey: self.pendingKey)
    }

    struct PendingNode {
        let id: UUID
        let origin: URL
        let join: OpenClawIDV2Join
    }

    private func pendingNodeKey(owner: UUID?) -> String {
        owner.map { "openclaw.mac.openClawID.pendingTools." + $0.uuidString } ?? "openclaw.mac.openClawID.pendingNode"
    }

    func stageNode(_ node: PendingNode, owner: UUID? = nil) throws {
        let key = self.pendingNodeKey(owner: owner)
        let current = self.defaults.dictionary(forKey: key)?["id"] as? String
        guard current == nil || current == node.id.uuidString else { throw OpenClawIDNodeEnrollmentError.notAdmitted }
        try node.join.savePending(id: node.id, origin: node.origin)
        self.defaults.set(["id": node.id.uuidString, "origin": node.origin.absoluteString], forKey: key)
    }

    func pendingNode(owner: UUID? = nil) throws -> PendingNode? {
        let key = self.pendingNodeKey(owner: owner)
        guard let fields = self.defaults.dictionary(forKey: key) as? [String: String],
              let id = fields["id"].flatMap(UUID.init(uuidString:)), let text = fields["origin"] else { return nil }
        let origin = try OpenClawIDNodeEnrollmentLink.discoveryOrigin(text)
        let join = try OpenClawIDV2Join.resume(id: id, origin: origin)
        _ = try join.nodeDescription()
        return .init(id: id, origin: origin, join: join)
    }

    func clearPendingNode(_ id: UUID, owner: UUID? = nil) {
        let key = self.pendingNodeKey(owner: owner)
        guard self.defaults.dictionary(forKey: key)?["id"] as? String == id.uuidString else { return }
        self.defaults.removeObject(forKey: key)
        OpenClawIDV2Join.forgetPending(id: id)
    }

    func movePendingTools(from previous: UUID, to next: UUID) {
        let key = self.pendingNodeKey(owner: previous)
        guard let fields = self.defaults.dictionary(forKey: key) else { return }
        self.defaults.set(fields, forKey: self.pendingNodeKey(owner: next))
        self.defaults.removeObject(forKey: key)
    }

    func lastRemoval() -> MacOpenClawIDRemoval? {
        guard let fields = self.defaults.dictionary(forKey: self.removalKey),
              let hostname = fields["hostname"] as? String,
              let timestamp = fields["timestamp"] as? Double,
              let origin = (fields["origin"] as? String).flatMap(MacOpenClawIDRemoval.Origin.init(rawValue:))
        else { return nil }
        return .init(
            hostname: hostname,
            date: Date(timeIntervalSince1970: timestamp),
            origin: origin,
            member: fields["member"] as? Bool ?? false)
    }

    func clearRemoval() {
        self.defaults.removeObject(forKey: self.removalKey)
    }

    /// Retain the local intent while the signed revocation and its lost-response verification run.
    func beginLocalRemoval(_ device: MacOpenClawIDDevice) {
        self.localRemoval = device.deviceEnrollmentID
    }

    func endLocalRemoval(_ device: MacOpenClawIDDevice) {
        if self.localRemoval == device.deviceEnrollmentID { self.localRemoval = nil }
    }

    /// Both local removal and a verified remote removal retire the same device-local state.
    func remove(
        _ device: MacOpenClawIDDevice,
        origin: MacOpenClawIDRemoval.Origin,
        now: Date = Date(),
        stopRoute: () -> Void = { MacOpenClawIDOperatorRoute.shared.stop() },
        deselectNode: (() -> Void)? = nil,
        forgetKeys: ((MacOpenClawIDDevice) async -> Void)? = nil,
        clearPrimary: () -> Void = { try? AppStateStore.shared.setPrimaryGateway(.clear) }) async
    {
        guard let current = self.load(), current.deviceEnrollmentID == device.deviceEnrollmentID else { return }
        let device = current
        let removal = MacOpenClawIDRemoval(
            hostname: device.hostname,
            date: now,
            origin: self.localRemoval == device.deviceEnrollmentID ? .here : origin,
            member: device.memberRole != nil)
        self.defaults.set([
            "hostname": removal.hostname, "shortName": removal.shortName,
            "timestamp": removal.date.timeIntervalSince1970, "origin": removal.origin.rawValue,
            "member": removal.member,
        ], forKey: self.removalKey)
        stopRoute()
        if let deselectNode {
            deselectNode()
        } else if let nodeID = device.nodeEnrollmentID {
            MacNodeModeCoordinator.shared.deselectOpenClawIDTarget(enrollmentID: nodeID)
        }
        if let pending = try? self.pendingNode(owner: device.deviceEnrollmentID) {
            self.clearPendingNode(pending.id, owner: device.deviceEnrollmentID)
        }
        self.save(nil)
        if forgetKeys == nil { self.saveSession(nil) }
        clearPrimary()
        if let forgetKeys {
            await forgetKeys(device)
        } else {
            await self.forgetKeys(device)
        }
    }

    /// The node coordinator's selection for this device's W_node, if it runs tools.
    func nodeTarget(_ device: MacOpenClawIDDevice) -> MacNodeOpenClawIDTarget? {
        guard device.memberRole == nil, device.memberAccountID == nil else { return nil }
        return device.nodeEnrollmentID.map {
            MacNodeOpenClawIDTarget(
                hostname: device.hostname,
                enrollmentID: $0,
                databaseURL: self.databaseURL,
                identityStore: OpenClawIDNodeIdentityKeychainStore(enrollmentID: $0, purpose: .node),
                clawID: device.approvedWith == .recoveryV2 ? device.clawID : nil,
                discoveryOrigin: device.approvedWith == .recoveryV2 ? device.discoveryOrigin : nil)
        }
    }

    /// What the operator route dials with: W, re-verified against the pin before every dial. The
    /// node key and Discovery session are read again for each verification, so turning tools on or
    /// off, or signing in again, takes effect without replacing the route.
    func operatorEnrollment() -> MacOpenClawIDOperatorEnrollment? {
        guard let device = self.load() else { return nil }
        let databaseURL = self.databaseURL
        return .init(id: device.deviceEnrollmentID, hostname: device.hostname) {
            if device.approvedWith == .recoveryV2 {
                let store = OpenClawIDNodeNativeTrustStore(
                    databaseURL: databaseURL,
                    enrollmentID: device.deviceEnrollmentID,
                    assertCurrent: {})
                let enrolled = try await OpenClawIDV2Credential.restore(
                    enrollmentID: device.deviceEnrollmentID,
                    hostname: device.hostname,
                    clawID: device.clawID,
                    discoveryOrigin: device.discoveryOrigin,
                    store: store)
                await store.close()
                guard enrolled.matchesOperator(memberAccountID: device.memberAccountID),
                      (device.memberRole == nil) == (device.memberAccountID == nil)
                else {
                    throw OpenClawIDNodeEnrollmentError.notAdmitted
                }
                let route = await MacOpenClawIDV2Route(store: self, device: device, channel: enrolled.channel)
                return MacOpenClawIDOperatorCredential(
                    identity: enrolled.identity,
                    verifiedTarget: { (enrolled.serverKey, enrolled.relayURL) },
                    close: {},
                    verifiedChannel: { try await route.resolve() },
                    signMembership: { statement in
                        try route.requireSelected()
                        return try enrolled.channel.dashboardMembershipProof(statement)
                    })
            }
            let peer = try await OpenClawIDNodeIdentity.loadOrCreate(store: OpenClawIDNodeIdentityKeychainStore(
                enrollmentID: device.deviceEnrollmentID, purpose: .devicePeer))
            let store = OpenClawIDNodeNativeTrustStore(
                databaseURL: databaseURL, enrollmentID: device.deviceEnrollmentID, assertCurrent: {})
            return MacOpenClawIDOperatorCredential(
                identity: peer,
                verifiedTarget: {
                    let (nodeID, session) = await MainActor.run {
                        (self.load()?.nodeEnrollmentID, self.session(for: device))
                    }
                    let node = try await nodeID.asyncMap {
                        try await OpenClawIDNodeIdentity.loadOrCreate(
                            store: OpenClawIDNodeIdentityKeychainStore(enrollmentID: $0, purpose: .node))
                    }
                    do {
                        let target = try await OpenClawIDDeviceRoute.refresh(
                            hostname: device.hostname,
                            discoveryOrigin: device.discoveryOrigin,
                            peer: peer,
                            admission: device.admission,
                            node: node,
                            session: session,
                            store: store)
                        return (target.serverKey, target.relayURL)
                    } catch let error as OpenClawIDNodeEnrollmentError
                        where error == .notAdmitted || error == .ownerReset
                    {
                        await self.remove(device, origin: .elsewhere)
                        throw error
                    }
                },
                close: { await store.close() })
        }
    }

    /// D for this device's own membership writes; it never crosses the node bridge.
    func deviceKey(_ device: MacOpenClawIDDevice) async throws -> OpenClawIDNodeIdentity {
        guard device.approvedWith != .recoveryV2 else { throw OpenClawIDNodeEnrollmentError.unsupportedVersion }
        return try await OpenClawIDNodeIdentity.loadOrCreate(store: OpenClawIDNodeIdentityKeychainStore(
            enrollmentID: device.deviceEnrollmentID, purpose: .device))
    }

    /// Deletes only the retired enrollment's keys, not a newly joined device's preferences.
    private func forgetKeys(_ device: MacOpenClawIDDevice) async {
        await Self.forgetKeys(device: device.deviceEnrollmentID, node: device.nodeEnrollmentID)
    }

    /// Deletes D and W (and W_node) of one enrollment from the Keychain.
    static func forgetKeys(device: UUID, node: UUID? = nil) async {
        OpenClawIDV2Credential.forget(enrollmentID: device)
        var stores = [
            OpenClawIDNodeIdentityKeychainStore(enrollmentID: device, purpose: .device),
            OpenClawIDNodeIdentityKeychainStore(enrollmentID: device, purpose: .devicePeer),
        ]
        if let node {
            OpenClawIDV2Credential.forget(enrollmentID: node)
            stores.append(OpenClawIDNodeIdentityKeychainStore(enrollmentID: node, purpose: .node))
        }
        for store in stores {
            try? await store.delete()
        }
    }

    // MARK: Discovery session (Keychain, device-only; it authenticates the person to Discovery only)

    private var sessionService: String {
        AppProfile.current.keychainService(base: "ai.openclaw.openclaw-id-session")
    }

    func session() -> OpenClawIDDiscoverySession? {
        guard let text = GenericPasswordKeychainStore.loadString(service: self.sessionService, account: "discovery"),
              let fields = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
              let token = fields["token"] as? String, let account = fields["account_id"] as? String,
              let expires = (fields["expires_at"] as? NSNumber)?.int64Value,
              expires > Int64(Date().timeIntervalSince1970)
        else { return nil }
        return .init(token: token, accountID: account, email: fields["email"] as? String, expiresAt: expires)
    }

    /// The saved Discovery session when it may re-read this device's claw: a member device's own
    /// account only.
    func session(for device: MacOpenClawIDDevice) -> OpenClawIDDiscoverySession? {
        guard let session = self.session() else { return nil }
        if let account = device.memberAccountID, !account.utf8.elementsEqual(session.accountID.utf8) { return nil }
        return session
    }

    func saveSession(_ session: OpenClawIDDiscoverySession?) {
        guard let session else {
            GenericPasswordKeychainStore.delete(service: self.sessionService, account: "discovery")
            return
        }
        var fields: [String: Any] = [
            "token": session.token, "account_id": session.accountID, "expires_at": session.expiresAt,
        ]
        fields["email"] = session.email
        guard let data = try? JSONSerialization.data(withJSONObject: fields),
              let text = String(data: data, encoding: .utf8) else { return }
        GenericPasswordKeychainStore.saveString(text, service: self.sessionService, account: "discovery")
    }
}

@MainActor
private final class MacOpenClawIDV2Route {
    private let store: MacOpenClawIDDeviceStore
    private var device: MacOpenClawIDDevice
    private let route: OpenClawIDV2DialRoute

    init(store: MacOpenClawIDDeviceStore, device: MacOpenClawIDDevice, channel: OpenClawIDV2Channel) {
        self.store = store
        self.device = device
        self.route = OpenClawIDV2DialRoute(channel)
    }

    func requireSelected() throws {
        guard self.store.load()?.sameOperator(as: self.device) == true else { throw CancellationError() }
    }

    func resolve() async throws -> OpenClawIDV2Channel {
        try self.requireSelected()
        do {
            let channel = try await self.route.resolve(
                session: self.store.session(for: self.device),
                discovery: OpenClawIDDiscoveryAccount(origin: self.device.discoveryOrigin),
                persist: { try await self.persist($0) })
            try self.requireSelected()
            return channel
        } catch OpenClawIDNodeEnrollmentError.ownerReset {
            await self.store.remove(self.device, origin: .elsewhere)
            throw OpenClawIDNodeEnrollmentError.ownerReset
        }
    }

    private func persist(_ claw: OpenClawIDV2Claw) async throws {
        let previous = self.device
        let id = try await OpenClawIDV2Credential.updateRoute(
            .discovered(claw),
            enrollmentID: previous.deviceEnrollmentID,
            hostname: previous.hostname,
            clawID: previous.clawID,
            discoveryOrigin: previous.discoveryOrigin,
            databaseURL: self.store.databaseURL)
        guard id != previous.deviceEnrollmentID else { return }
        guard let current = self.store.load(), current.sameOperator(as: previous), !Task.isCancelled else {
            OpenClawIDV2Credential.forget(enrollmentID: id)
            throw CancellationError()
        }
        self.device = current
        self.device.deviceEnrollmentID = id
        self.device.memberRole = claw.memberRole
        self.store.save(self.device)
        self.store.movePendingTools(from: previous.deviceEnrollmentID, to: id)
        MacOpenClawIDOperatorRoute.shared.didRefreshRoute(from: previous.deviceEnrollmentID, to: id)
        OpenClawIDV2Credential.forget(enrollmentID: previous.deviceEnrollmentID)
    }
}

extension Optional {
    fileprivate func asyncMap<T>(_ transform: (Wrapped) async throws -> T) async rethrows -> T? {
        guard let self else { return nil }
        return try await transform(self)
    }
}
