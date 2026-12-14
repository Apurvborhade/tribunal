// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {EscrowVault} from "../src/EscrowVault.sol";
import {BaseTest} from "./utils/BaseTest.sol";
import {SigUtils} from "./utils/SigUtils.sol";

/// @notice Proves the off-chain typed data (ts/eip712.ts) and the vault agree, byte for byte.
/// Each vector in ts/vectors/accept.json was signed by viem; here the REAL vault must accept it.
/// If this fails after a contract change, the API would reject or mis-sign every offer.
contract GoldenVectorsTest is BaseTest {
    string internal json;

    function setUp() public override {
        super.setUp();
        json = vm.readFile(string.concat(vm.projectRoot(), "/ts/vectors/accept.json"));
    }

    function _s(uint256 i, string memory key) internal pure returns (string memory) {
        return string.concat(".vectors[", vm.toString(i), "].", key);
    }

    function test_GoldenVectors_vaultAcceptsViemSignatures() public {
        uint256 n;
        while (vm.keyExistsJson(json, string.concat(".vectors[", vm.toString(n), "]"))) n++;
        assertGt(n, 0, "no vectors");

        for (uint256 i; i < n; i++) {
            uint256 snap = vm.snapshotState();

            uint256 chainId = vm.parseJsonUint(json, _s(i, "chainId"));
            address where = vm.parseJsonAddress(json, _s(i, "verifyingContract"));
            address vClient = vm.parseJsonAddress(json, _s(i, "client"));
            address vProvider = vm.parseJsonAddress(json, _s(i, "provider"));
            uint128 amount = uint128(vm.parseUint(vm.parseJsonString(json, _s(i, "amount"))));
            uint48 deadline = uint48(vm.parseUint(vm.parseJsonString(json, _s(i, "deadline"))));
            bytes32 termsHash = vm.parseJsonBytes32(json, _s(i, "termsHash"));
            uint256 nonce = vm.parseUint(vm.parseJsonString(json, _s(i, "nonce")));
            bytes32 digest = vm.parseJsonBytes32(json, _s(i, "digest"));
            bytes memory sig = vm.parseJsonBytes(json, _s(i, "signature"));

            // Put a real vault at the vector's address, on the vector's chain.
            vm.chainId(chainId);
            deployCodeTo(
                "EscrowVault.sol:EscrowVault",
                abi.encode(IERC20(address(usdc)), treasury, address(exec), address(court), FEE_BPS, MAX_ESCROW, MAX_TOTAL, owner),
                where
            );
            EscrowVault v = EscrowVault(where);

            // Independent digest construction agrees with viem's.
            assertEq(
                SigUtils.acceptDigest(where, vClient, vProvider, amount, deadline, termsHash, nonce), digest, "digest"
            );

            // And the real contract accepts the viem signature.
            uint256 total = amount + _fee(amount);
            _fund(vClient, total);
            vm.startPrank(vClient);
            usdc.approve(where, total);
            uint256 id = v.createAgreement(vProvider, amount, deadline, termsHash, nonce, sig);
            vm.stopPrank();
            assertEq(v.getAgreement(id).provider, vProvider);
            assertTrue(v.usedNonce(vProvider, nonce));

            vm.revertToState(snap);
        }
    }

    /// Verdicts signed by viem (ts/vectors/verdict.json) must give the digest the executor checks
    /// and recover to the signer. SigUtils.verdictDigest is the construction the executor tests already trust.
    function test_GoldenVectors_verdictDigestsMatch() public {
        string memory vj = vm.readFile(string.concat(vm.projectRoot(), "/ts/vectors/verdict.json"));
        uint256 n;
        while (vm.keyExistsJson(vj, string.concat(".vectors[", vm.toString(n), "]"))) n++;
        assertGt(n, 0, "no verdict vectors");
        for (uint256 i; i < n; i++) {
            string memory p = string.concat(".vectors[", vm.toString(i), "].");
            vm.chainId(vm.parseJsonUint(vj, string.concat(p, "chainId")));
            bytes32 digest = SigUtils.verdictDigest(
                vm.parseJsonAddress(vj, string.concat(p, "verifyingContract")),
                vm.parseUint(vm.parseJsonString(vj, string.concat(p, "agreementId"))),
                uint8(vm.parseJsonUint(vj, string.concat(p, "round"))),
                uint8(vm.parseJsonUint(vj, string.concat(p, "clientPct"))),
                vm.parseJsonBytes32(vj, string.concat(p, "reasoningHash")),
                uint48(vm.parseUint(vm.parseJsonString(vj, string.concat(p, "validUntil"))))
            );
            assertEq(digest, vm.parseJsonBytes32(vj, string.concat(p, "digest")), "verdict digest");
            bytes memory sig = vm.parseJsonBytes(vj, string.concat(p, "signature"));
            (bytes32 r, bytes32 s_) = abi.decode(sig, (bytes32, bytes32));
            uint8 v = uint8(sig[64]);
            assertEq(ecrecover(digest, v, r, s_), vm.parseJsonAddress(vj, string.concat(p, "signer")), "signer");
        }
    }
}
