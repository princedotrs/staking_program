import * as anchor from "@coral-xyz/anchor";
import { Program, BN } from "@coral-xyz/anchor";
import { StackingProgram } from "../target/types/stacking_program";
import wallet from "../Admin-wallet.json";
import {
  Commitment,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  SYSVAR_CLOCK_PUBKEY,
} from "@solana/web3.js";
import {
  createMint,
  getAssociatedTokenAddressSync,
  getOrCreateAssociatedTokenAccount,
  mintTo,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { assert } from "chai";
import { ASSOCIATED_PROGRAM_ID } from "@coral-xyz/anchor/dist/cjs/utils/token";
import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import {
  createSignerFromKeypair,
  generateSigner,
  keypairIdentity,
  percentAmount,
} from "@metaplex-foundation/umi";
import {
  createNft,
  findMasterEditionPda,
  findMetadataPda,
  mplTokenMetadata,
  verifySizedCollectionItem,
} from "@metaplex-foundation/mpl-token-metadata";
import { randomBytes } from "crypto";

const METADATA_PROGRAM_ID = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
const LOCK_PERIOD_SECS = 1;

describe("stacking_program", () => {
  const commitment: Commitment = "confirmed";

  // ---------- Helpers ----------

  const confirmTx = async (signature: string) => {
    const latestBlockhash = await connection.getLatestBlockhash();
    await connection.confirmTransaction({ signature, ...latestBlockhash }, commitment);
  };

  const confirmTxs = async (signatures: string[]) => {
    await Promise.all(signatures.map(confirmTx));
  };

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  // Unix timestamp as the program sees it (Clock sysvar). On a local validator (surfpool) this
  // does not follow wall-clock time: it only moves forward when transactions are processed.
  const getChainTime = async (): Promise<number> => {
    const clock = await connection.getAccountInfo(SYSVAR_CLOCK_PUBKEY, commitment);
    return Number(clock!.data.readBigInt64LE(32)); // unix_timestamp field
  };

  // Block until the on-chain clock has passed the end of the stake's lock period. Sends a
  // 1-lamport self-transfer on each poll so a local validator keeps producing blocks.
  const waitForUnlock = async (stakeAccount: PublicKey, timeoutMs = 120_000) => {
    const stake = await program.account.stakeAccount.fetch(stakeAccount);
    const unlockAt = stake.stakedAt.toNumber() + stake.lockPeriod.toNumber();
    const deadline = Date.now() + timeoutMs;
    let now = await getChainTime();
    while (now < unlockAt) {
      if (Date.now() > deadline) {
        throw new Error(`chain clock stuck at ${now}, lock ends at ${unlockAt}`);
      }
      await sleep(500);
      await provider.sendAndConfirm!(
        new anchor.web3.Transaction().add(
          SystemProgram.transfer({ fromPubkey: user.publicKey, toPubkey: user.publicKey, lamports: 1 })
        ),
        [user]
      );
      now = await getChainTime();
    }
    console.log(`unlocked: chain time ${now}, unlock time ${unlockAt}`);
  };

  const logRewards = async () => {
    const balance = await connection.getTokenAccountBalance(userRewardAta);
    console.log("rewards received:", balance.value.uiAmount);
  };

  // ---------- Setup ----------

  anchor.setProvider(anchor.AnchorProvider.env());

  const program = anchor.workspace.stackingProgram as Program<StackingProgram>;
  const provider = anchor.getProvider();
  const connection = provider.connection;

  const admin = Keypair.fromSecretKey(new Uint8Array(wallet));
  const user = Keypair.generate();

  const config = PublicKey.findProgramAddressSync([Buffer.from("config")], program.programId)[0];
  const rewardMint = PublicKey.findProgramAddressSync(
    [Buffer.from("rewards"), config.toBuffer()],
    program.programId
  )[0];
  const userAccount = PublicKey.findProgramAddressSync(
    [Buffer.from("user"), user.publicKey.toBuffer()],
    program.programId
  )[0];

  // Metaplex (umi) client acting as the user, used to create the NFTs.
  const umi = createUmi(connection);
  const creator = createSignerFromKeypair(
    umi,
    umi.eddsa.createKeypairFromSecretKey(new Uint8Array(user.secretKey))
  );
  umi.use(keypairIdentity(creator));
  umi.use(mplTokenMetadata());

  const nftMint = generateSigner(umi);
  const collectionMint = generateSigner(umi);

  // Plain SPL token used for the SPL staking tests.
  let splMint: PublicKey;
  let userRewardAta: PublicKey;

  const newSeed = () => new BN(randomBytes(8));

  // ---------- Tests ----------

  it("Airdrop and create mints", async () => {
    await Promise.all(
      [admin, user].map((k) => connection.requestAirdrop(k.publicKey, 100 * LAMPORTS_PER_SOL))
    ).then(confirmTxs);

    splMint = await createMint(connection, user, user.publicKey, user.publicKey, 6);
    console.log("spl mint:", splMint.toBase58());

    // Collection NFT
    await createNft(umi, {
      mint: collectionMint,
      name: "Royal Collection",
      symbol: "ROYAL",
      uri: "https://arweave.net/69",
      sellerFeeBasisPoints: percentAmount(6.9),
      creators: null,
      collectionDetails: { __kind: "V1", size: 10 },
    }).sendAndConfirm(umi);
    console.log("collection created:", collectionMint.publicKey.toString());

    // NFT that belongs to the collection
    await createNft(umi, {
      mint: nftMint,
      name: "King",
      symbol: "KING",
      uri: "https://arweave.net/96",
      sellerFeeBasisPoints: percentAmount(6.9),
      creators: null,
      collection: { verified: false, key: collectionMint.publicKey },
    }).sendAndConfirm(umi);
    console.log("NFT created:", nftMint.publicKey.toString());

    // Verify the NFT as part of the collection
    await verifySizedCollectionItem(umi, {
      metadata: findMetadataPda(umi, { mint: nftMint.publicKey }),
      collectionAuthority: creator,
      collectionMint: collectionMint.publicKey,
      collection: findMetadataPda(umi, { mint: collectionMint.publicKey }),
      collectionMasterEditionAccount: findMasterEditionPda(umi, { mint: collectionMint.publicKey }),
    }).sendAndConfirm(umi);
    console.log("collection NFT verified");
  });

  it("Initializes config", async () => {
    const tx = await program.methods
      .initializeConfig(
        100, // points per NFT stake
        10, // points per SOL stake
        1, // points per SPL stake
        new BN(LOCK_PERIOD_SECS), // min lock period (seconds)
        100 // 1
      )
      .accountsStrict({
        admin: admin.publicKey,
        config,
        rewardMint,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([admin])
      .rpc();

    console.log("tx:", tx);
  });

  it("Initializes user", async () => {
    const tx = await program.methods
      .initializeUser()
      .accountsStrict({
        user: user.publicKey,
        userAccount,
        systemProgram: SystemProgram.programId,
      })
      .signers([user])
      .rpc();

    console.log("tx:", tx);
  });

  describe("NFT staking", () => {
    let seed: BN;
    let stakeAccount: PublicKey;
    let nftAta: PublicKey;

    const nftAccounts = () => ({
      user: user.publicKey,
      mint: nftMint.publicKey,
      collectionMint: collectionMint.publicKey,
      mintAta: nftAta,
      rewardMint,
      userRewardAta,
      metadata: findMetadataPda(umi, { mint: nftMint.publicKey })[0],
      masterEdition: findMasterEditionPda(umi, { mint: nftMint.publicKey })[0],
      stakeAccount,
      config,
      userAccount,
      tokenProgram: TOKEN_PROGRAM_ID,
      metadataProgram: METADATA_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    });

    it("stakes NFT", async () => {
      seed = newSeed();
      nftAta = getAssociatedTokenAddressSync(new PublicKey(nftMint.publicKey), user.publicKey);

      userRewardAta = (
        await getOrCreateAssociatedTokenAccount(connection, user, rewardMint, user.publicKey)
      ).address;

      stakeAccount = PublicKey.findProgramAddressSync(
        [
          Buffer.from("stake"),
          config.toBuffer(),
          new PublicKey(nftMint.publicKey).toBuffer(),
          seed.toArrayLike(Buffer, "le", 8),
        ],
        program.programId
      )[0];

      const tx = await program.methods
        .stakeNft(seed, true, new BN(LOCK_PERIOD_SECS))
        .accountsStrict(nftAccounts())
        .signers([user])
        .rpc();

      console.log("tx:", tx);
      await logRewards();

      const userState = await program.account.userAccount.fetch(userAccount);
      console.log("staked amount:", userState.nftStakedAmount.toNumber());
      console.log("points:", userState.points.toNumber());

      const stakeState = await program.account.stakeAccount.fetch(stakeAccount);
      console.log("staked at:", stakeState.stakedAt.toNumber());
    });

    it("unstakes NFT", async () => {
      await waitForUnlock(stakeAccount);

      const tx = await program.methods
        .unstakeNft()
        .accountsStrict(nftAccounts())
        .signers([user])
        .rpc();

      console.log("tx:", tx);
      await logRewards();
    });
  });

  describe("SOL staking", () => {
    let stakeAccount: PublicKey;

    it("stakes SOL", async () => {
      const seed = newSeed();

      stakeAccount = PublicKey.findProgramAddressSync(
        [Buffer.from("stake"), config.toBuffer(), user.publicKey.toBuffer(), seed.toArrayLike(Buffer, "le", 8)],
        program.programId
      )[0];

      const balanceBefore = await connection.getBalance(user.publicKey);

      const tx = await program.methods
        .stakeSol(seed, new BN(LAMPORTS_PER_SOL), true, new BN(LOCK_PERIOD_SECS))
        .accountsStrict({
          user: user.publicKey,
          rewardMint,
          userRewardAta,
          stakeAccount,
          config,
          userAccount,
          tokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([user])
        .rpc();

      console.log("tx:", tx);

      const balanceAfter = await connection.getBalance(user.publicKey);
      console.log("balance change (SOL):", (balanceAfter - balanceBefore) / LAMPORTS_PER_SOL);
      await logRewards();
    });

    it("unstakes SOL", async () => {
      await waitForUnlock(stakeAccount);

      const balanceBefore = await connection.getBalance(user.publicKey);

      const tx = await program.methods
        .unstakeSol()
        .accountsStrict({
          user: user.publicKey,
          rewardMint,
          userRewardAta,
          stakeAccount,
          config,
          userAccount,
          tokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([user])
        .rpc();

      console.log("tx:", tx);

      const balanceAfter = await connection.getBalance(user.publicKey);
      console.log("balance change (SOL):", (balanceAfter - balanceBefore) / LAMPORTS_PER_SOL);
      await logRewards();
    });
  });

  describe("SPL token staking", () => {
    let userSplAta: PublicKey;
    let vaultAta: PublicKey;
    let stakeAccount: PublicKey;

    const splAccounts = () => ({
      user: user.publicKey,
      mint: splMint,
      mintAta: userSplAta,
      rewardMint,
      userRewardAta,
      stakeAccount,
      config,
      vaultAta,
      userAccount,
      tokenProgram: TOKEN_PROGRAM_ID,
      associatedTokenProgram: ASSOCIATED_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    });

    it("stakes SPL token", async () => {
      const seed = newSeed();

      userSplAta = (
        await getOrCreateAssociatedTokenAccount(connection, user, splMint, user.publicKey)
      ).address;

      await mintTo(connection, user, splMint, userSplAta, user.publicKey, 1000 * 1_000_000).then(
        confirmTx
      );

      stakeAccount = PublicKey.findProgramAddressSync(
        [
          Buffer.from("stake"),
          config.toBuffer(),
          user.publicKey.toBuffer(),
          splMint.toBuffer(),
          seed.toArrayLike(Buffer, "le", 8),
        ],
        program.programId
      )[0];

      vaultAta = getAssociatedTokenAddressSync(splMint, stakeAccount, true);

      const tx = await program.methods
        .stakeSpl(seed, new BN(10_000_000), true, new BN(LOCK_PERIOD_SECS))
        .accountsStrict(splAccounts())
        .signers([user])
        .rpc();

      console.log("tx:", tx);

      const vaultBalance = await connection.getTokenAccountBalance(vaultAta);
      assert.equal(vaultBalance.value.uiAmount, 10, "vault balance mismatch");
      await logRewards();
    });

    it("unstakes SPL token", async () => {
      await waitForUnlock(stakeAccount);

      const tx = await program.methods
        .unstakeSpl()
        .accountsStrict(splAccounts())
        .signers([user])
        .rpc();

      console.log("tx:", tx);
      await logRewards();
    });
  });
});
