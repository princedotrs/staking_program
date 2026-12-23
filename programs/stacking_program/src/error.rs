use anchor_lang::prelude::*;

#[error_code]
pub enum ErrorCode {
    #[msg("Freeze Periode Not Passed")]
    FreezePeriodeNotPassed,

    #[msg("Invalid amount")]
    InvalidAmount,

    #[msg("Invalid admin")]
    InvalidAdmin,

    #[msg("Over Flow")]
    OverFlow,

    #[msg("Under Flow")]
    UnderFlow,

    #[msg("Stake Periode is too Low")]
    TooLessStakePeriod,

    #[msg("NFT is not part of the expected verified collection")]
    InvalidCollection,

    #[msg("Signer does not own this stake")]
    InvalidOwner,
}
