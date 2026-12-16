// script/Deploy.s.sol
// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {EscrowVault} from "../src/EscrowVault.sol";
import {VerdictExecutor} from "../src/VerdictExecutor.sol";
import {AppealCourt} from "../src/AppealCourt.sol";
import {IEscrowVault} from "../src/interfaces/IEscrowVault.sol";

contract Deploy is Script {
    struct Config {
        address usdc;
        address owner;
        address treasury;
        address signer;
        // Limits in USDC base units (6 decimals). Defaults suit a testnet; set them on purpose for mainnet.
        // The owner can change the caps later with setCaps (the fee is fixed at deploy).
        uint128 maxEscrow;
        uint128 maxTotal;
        uint16 feeBps;
    }

    function config() internal view returns (Config memory c) {
        c.usdc = vm.envAddress("USDC");
        c.owner = vm.envAddress("OWNER");
        c.treasury = vm.envAddress("TREASURY");
        c.signer = vm.envAddress("VERDICT_SIGNER");
        c.maxEscrow = uint128(vm.envOr("MAX_ESCROW", uint256(1_000e6))); // 1,000 USDC per agreement
        c.maxTotal = uint128(vm.envOr("MAX_TOTAL", uint256(100_000e6))); // 100,000 USDC in total
        c.feeBps = uint16(vm.envOr("FEE_BPS", uint256(20))); // 0.2%
        require(c.maxEscrow > 0 && c.maxEscrow <= c.maxTotal, "bad caps");
        // None of these can be fixed cheaply later: the vault's treasury and token are immutable, and a
        // new verdict signer takes 72 hours.
        require(c.owner != address(0) && c.treasury != address(0), "OWNER and TREASURY must be set");
        require(c.signer != address(0), "VERDICT_SIGNER must be set");
        require(c.signer != c.owner || block.chainid == 84532, "owner and verdict signer must be different keys");
        require(c.usdc.code.length > 0, "USDC is not a contract on this chain");
        require(IERC20Metadata(c.usdc).decimals() == 6, "USDC must have 6 decimals");
    }

    function run() external {
        Config memory c = config();
        vm.startBroadcast();
        // The executor and court need the vault's address, and the vault needs theirs: predict it.
        // Ask who is broadcasting: with --account / --keystore, msg.sender here is not the deployer.
        (, address deployer,) = vm.readCallers();
        address predictedVault = vm.computeCreateAddress(deployer, vm.getNonce(deployer) + 2);
        VerdictExecutor exec = new VerdictExecutor(predictedVault, c.signer, c.owner);
        AppealCourt court = new AppealCourt(IERC20(c.usdc), IEscrowVault(predictedVault), c.treasury, c.owner);
        EscrowVault vault = deployVault(c, address(exec), address(court));
        require(address(vault) == predictedVault, "address prediction failed");
        vm.stopBroadcast();

        console2.log("executor", address(exec));
        console2.log("court", address(court));
        console2.log("vault", address(vault));
        console2.log("block", block.number);
        console2.log("maxEscrow", c.maxEscrow);
        console2.log("maxTotal", c.maxTotal);
    }

    function deployVault(Config memory c, address exec, address court) internal returns (EscrowVault) {
        return new EscrowVault(IERC20(c.usdc), c.treasury, exec, court, c.feeBps, c.maxEscrow, c.maxTotal, c.owner);
    }
}
